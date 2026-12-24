import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;
vi.mock('../server/db/connection.js', () => ({ getDb: () => testDb }));
vi.mock('../server/engine/worker-pool.js', () => ({ workerPool: { enqueue: vi.fn() } }));

const { checkDelivery, getDeliveryWatch, setDeliveryFollowUp, trackDelivery } = await import('../server/engine/delivery-watcher.js');
const { handleGitHubPrFeedbackEvent } = await import('../server/services/pr-feedback-service.js');
const { eventBus } = await import('../server/engine/event-bus.js');

const PR = 'https://github.com/o/r/pull/7';
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

describe('delivery watcher', () => {
  const originalPath = process.env.PATH;
  let template: string;
  let root: string;
  let repo: string;

  const head = () => git(repo, 'rev-parse', 'pipeline/p1');
  const github = (pr: object = {}, checks: object[] = [{ bucket: 'pass', name: 'test', state: 'SUCCESS', link: '' }]) => {
    writeFileSync(join(root, 'pr.json'), JSON.stringify({
      state: 'OPEN', isDraft: false, headRefOid: head(), mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      reviewDecision: '', reviews: [], statusCheckRollup: checks, ...pr,
    }));
    writeFileSync(join(root, 'checks.json'), JSON.stringify(checks));
  };
  const check = async (times = 1) => {
    for (let i = 0; i < times; i++) await checkDelivery('p1');
    return getDeliveryWatch('p1')!;
  };
  const merges = () => existsSync(join(root, 'merges')) ? readFileSync(join(root, 'merges'), 'utf8').trim().split('\n') : [];
  const fixers = () => testDb.prepare("SELECT id, name, input FROM tasks WHERE name LIKE '%Fix (#7)%'").all() as Array<{ id: string; name: string; input: string }>;
  const commit = (cwd: string, file: string, body: string) => {
    writeFileSync(join(cwd, file), body);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-m', `change ${file}`);
  };

  // Copying a prepared repository is much faster than running git for each test.
  beforeAll(() => {
    template = mkdtempSync(join(tmpdir(), 'af-watch-template-'));
    const repo = join(template, 'repo');
    mkdirSync(repo);
    git(template, 'init', '--bare', '-b', 'main', 'origin.git');
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@agentflow.dev');
    git(repo, 'config', 'user.name', 'Test');
    commit(repo, 'a.txt', 'base\n');
    git(repo, 'remote', 'add', 'origin', '../origin.git');
    git(repo, 'checkout', '-b', 'pipeline/p1');
    commit(repo, 'a.txt', 'ours\n');
    git(repo, 'push', 'origin', 'main', 'pipeline/p1');
    git(repo, 'checkout', 'main');
  });
  afterAll(() => rmSync(template, { recursive: true, force: true }));

  beforeEach(() => {
    testDb = createTestDb();
    root = mkdtempSync(join(tmpdir(), 'af-watch-'));
    cpSync(template, root, { recursive: true });
    repo = join(root, 'repo');
    testDb.prepare("INSERT INTO agents (id, name, prompt) VALUES ('developer', 'Dev', '')").run();
    testDb.prepare("INSERT INTO pipelines (id, name, status, created, working_dir, git_branch, integration_branch, autonomy_mode) VALUES ('p1', 'App', 'completed', 'now', ?, 'main', 'pipeline/p1', 'autopilot')").run(repo);

    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$1 $2" in
  "pr view") test -f "${root}/offline" && { echo "no network" >&2; exit 1; }; cat "${root}/pr.json" ;;
  "pr checks") cat "${root}/checks.json" ;;
  "run view") printf 'job\\tstep\\t2026-12-24T10:00:00.0Z expected 1 to be 2\\n' ;;
  "repo view") echo '{"mergeCommitAllowed":false,"squashMergeAllowed":true}' ;;
  "pr merge") echo "$@" >> "${root}/merges"; echo '{"state":"MERGED"}' > "${root}/pr.json" ;;
esac
`);
    chmodSync(join(bin, 'gh'), 0o755);
    process.env.PATH = `${bin}:${originalPath}`;
    trackDelivery('p1', PR, 'merge');
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    testDb.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('merges exactly the commit that was green twice', async () => {
    const merged = vi.fn();
    eventBus.on('delivery:merged', merged);
    github();
    expect((await check()).state).toBe('watching');
    expect(merges()).toEqual([]);

    expect((await check()).state).toBe('merged');
    expect(merges()).toEqual([`pr merge ${PR} --squash --match-head-commit ${head()}`]);
    await check(2);
    expect(merges()).toHaveLength(1);
    expect(merged).toHaveBeenCalledOnce();
  });

  it('never merges when it was not asked to', async () => {
    github();
    setDeliveryFollowUp('p1', 'fix');
    expect((await check(3)).detail).toContain('Ready for you to merge');
    setDeliveryFollowUp('p1', 'none');
    expect((await check(3)).detail).toBe('');
    expect(merges()).toEqual([]);
  });

  it.each([
    ['a check is still running', {}, [{ bucket: 'pass', name: 'a' }, { bucket: 'pending', name: 'b' }], 'watching'],
    ['a check was cancelled', {}, [{ bucket: 'pass', name: 'a' }, { bucket: 'cancel', name: 'b' }], 'attention'],
    ['no check has started', {}, [], 'watching'],
    ['every check was skipped', {}, [{ bucket: 'skipping', name: 'a' }], 'watching'],
    ['the PR is a draft', { isDraft: true }, undefined, 'attention'],
    ['a review is required', { reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' }, undefined, 'attention'],
    ['a rule blocks it', { mergeStateStatus: 'BLOCKED' }, undefined, 'attention'],
    ['GitHub has not decided', { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }, undefined, 'watching'],
    ['a reviewer objected to an older commit', { reviews: [{ author: { login: 'a' }, authorAssociation: 'MEMBER', state: 'CHANGES_REQUESTED', body: 'x', commit: { oid: 'old' } }] }, undefined, 'attention'],
    ['the PR has a commit that is not ours', { headRefOid: 'f'.repeat(40) }, undefined, 'attention'],
  ])('does not merge while %s', async (_name, pr, checks, state) => {
    github(pr, checks);
    expect((await check(3)).state).toBe(state);
    expect(merges()).toEqual([]);
    expect(fixers()).toEqual([]);
  });

  it('asks for the user when CI never runs, and waits for open tasks', async () => {
    github({}, []);
    await check();
    testDb.prepare("UPDATE delivery_watches SET head_seen_at = '2026-01-01T00:00:00Z'").run();
    expect(await check()).toMatchObject({ state: 'attention', detail: expect.stringContaining('No CI check ran') });

    testDb.prepare("INSERT INTO tasks (id, pipeline_id, name, agent_id, status) VALUES ('t1', 'p1', 'Next', 'developer', 'queued')").run();
    trackDelivery('p1', PR);
    github();
    expect((await check(3)).detail).toContain('1 unfinished task');
    expect(merges()).toEqual([]);
  });

  it('starts one fix with the CI log, and stops when the fix changes nothing', async () => {
    const failed = (name: string) => ({ bucket: 'fail', name, state: 'FAILURE', link: 'https://github.com/o/r/actions/runs/1/job/2' });
    github({}, [failed('lint'), failed('test')]);
    expect((await check()).state).toBe('fixing');
    expect((await check(2)).state).toBe('fixing');
    expect(fixers()).toHaveLength(1);
    expect(fixers()[0]!.input).toContain('expected 1 to be 2');
    expect(fixers()[0]!.input).not.toContain('2026-12-24T10');

    expect(handleGitHubPrFeedbackEvent({
      eventType: 'check_run',
      payload: { action: 'completed', check_run: { name: 'lint', conclusion: 'failure', check_suite: { head_branch: 'pipeline/p1' } } },
    }).handled).toBe(false);

    testDb.prepare("UPDATE tasks SET status = 'completed'").run();
    expect((await check()).state).toBe('attention');
    expect(fixers()).toHaveLength(1);
  });

  it('takes instructions only from reviewers with access to the repository', async () => {
    const review = (authorAssociation: string) => ({
      author: { login: 'someone' }, authorAssociation, state: 'CHANGES_REQUESTED', body: 'Add a guard', commit: { oid: head() },
    });
    github({ reviews: [review('NONE')] });
    await check();
    expect(fixers()).toEqual([]);

    github({ reviews: [review('COLLABORATOR')] });
    await check();
    expect(fixers()[0]!.input).toContain('Add a guard');
    expect(merges()).toEqual([]);
  });

  it('brings in the base branch, and starts a fix only for real conflicts', async () => {
    commit(repo, 'b.txt', 'new\n');
    git(repo, 'push', 'origin', 'main');
    const before = head();
    github({ mergeStateStatus: 'BEHIND' });
    expect((await check()).detail).toContain('Updated with the latest main');
    expect(head()).not.toBe(before);
    expect(git(repo, 'ls-remote', 'origin', 'refs/heads/pipeline/p1')).toContain(head());

    commit(repo, 'a.txt', 'theirs\n');
    git(repo, 'push', 'origin', 'main');
    github({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });
    expect((await check()).state).toBe('fixing');
    expect(fixers()[0]!.input).toContain('- a.txt');
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('alerts only when GitHub stays out of reach', async () => {
    github();
    writeFileSync(join(root, 'offline'), '');
    expect((await check(2)).state).toBe('watching');
    expect(await check()).toMatchObject({ state: 'attention', detail: 'no network' });
    rmSync(join(root, 'offline'));
    expect((await check()).state).toBe('watching');
  });
});
