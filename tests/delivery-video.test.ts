import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;
let root: string;
let playwrightInstalled = true;
let checksPassed = true;

vi.mock('../server/db/connection.js', () => ({ getDb: () => testDb }));
vi.mock('../server/engine/browser-qa-runner.js', async (original) => ({
  ...(await original<typeof import('../server/engine/browser-qa-runner.js')>()),
  getGateArtifactsBaseDir: () => join(root, 'artifacts'),
  getPlaywrightStatus: async () => ({ installed: playwrightInstalled, installCommand: 'install-it', note: '' }),
}));
vi.mock('../server/engine/worktree-e2e-runner.js', async (original) => ({
  ...(await original<typeof import('../server/engine/worktree-e2e-runner.js')>()),
  runWorktreeE2eQa: async ({ artifactDir, workingDir }: { artifactDir: string; workingDir: string }) => {
    expect(existsSync(join(workingDir, 'feature.txt'))).toBe(true);
    const screenshotPath = join(artifactDir, 'qa.png');
    writeFileSync(join(artifactDir, 'test-video.webm'), 'video-bytes');
    writeFileSync(screenshotPath, 'png-bytes');
    return { status: checksPassed ? 'passed' : 'failed', exitCode: 0, stdout: '', stderr: '', durationMs: 1, screenshotPath };
  },
}));

const { deliverPullRequestWithVideo } = await import('../server/engine/delivery-video.js');
const { createDeliveryPullRequest } = await import('../server/engine/merge-train.js');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

describe('delivery PR video', () => {
  const originalPath = process.env.PATH;
  let repo: string;
  let origin: string;
  const ghCalls = () => existsSync(join(root, 'gh.log')) ? readFileSync(join(root, 'gh.log'), 'utf8') : '';
  const videoDir = () => join(root, 'artifacts', 'p1', 'video');

  beforeEach(() => {
    playwrightInstalled = true;
    checksPassed = true;
    testDb = createTestDb();
    root = mkdtempSync(join(tmpdir(), 'af-video-test-'));
    repo = join(root, 'repo');
    origin = join(root, 'origin.git');
    mkdirSync(repo);
    git(root, 'init', '--bare', origin);
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@agentflow.dev');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'commit', '--allow-empty', '-m', 'init');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'checkout', '-b', 'pipeline/p1');
    writeFileSync(join(repo, 'feature.txt'), 'x');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'feat: x');
    git(repo, 'checkout', 'main');
    testDb.prepare("INSERT INTO pipelines (id, name, status, created, working_dir, git_branch, integration_branch) VALUES ('p1', 'App', 'completed', '2026-12-24 12:00', ?, 'main', 'pipeline/p1')").run(repo);

    // Stand-in for the GitHub CLI: logs its arguments and remembers the PR it opened.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "$@" >> "${root}/gh.log"
case "$1 $2" in
  "pr list") case "$*" in *isCrossRepository*) cat "${root}/pr" 2>/dev/null || true ;; *) echo https://github.com/fork/r/pull/9 ;; esac ;;
  "pr create") echo https://github.com/o/r/pull/7 | tee "${root}/pr" ;;
  "pr comment") test ! -f "${root}/fail-comment" ;;
esac
`);
    chmodSync(join(bin, 'gh'), 0o755);
    process.env.PATH = `${bin}:${originalPath}`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    testDb.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('publishes the video outside branches and tags, links it and keeps nothing locally', async () => {
    const result = await deliverPullRequestWithVideo('p1');
    expect(result).toMatchObject({ prUrl: 'https://github.com/o/r/pull/7', created: true });
    expect(result.video.error).toBeUndefined();

    const [sha, ref] = git(origin, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/agentflow').split(' ');
    expect(ref).toMatch(/^refs\/agentflow\/media\/pr-7\//);
    expect(result.video.url).toBe(`https://github.com/o/r/raw/${sha}/video.webm`);
    expect(git(origin, 'show', `${sha}:video.webm`)).toBe('video-bytes');
    expect(git(origin, 'show', `${sha}:screenshot.png`)).toBe('png-bytes');
    expect(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags')).toBe('refs/heads/pipeline/p1');
    expect(ghCalls()).toContain(result.video.url!);

    expect(existsSync(videoDir())).toBe(false);
    expect(() => git(repo, 'cat-file', '-e', sha!)).toThrow();
    expect(git(repo, 'status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('says so in the PR when the checks failed during the recording', async () => {
    checksPassed = false;
    expect((await deliverPullRequestWithVideo('p1')).video.checksPassed).toBe(false);
    expect(ghCalls()).toContain('Browser checks **failed**');
  });

  it('leaves GitHub untouched when Playwright is missing', async () => {
    playwrightInstalled = false;
    await expect(deliverPullRequestWithVideo('p1')).rejects.toThrow('install-it');
    expect(ghCalls()).toBe('');
    expect(git(origin, 'for-each-ref')).toBe('');
  });

  it('keeps the PR and at most one local recording when the video cannot be linked', async () => {
    writeFileSync(join(root, 'fail-comment'), '');
    for (let i = 0; i < 2; i++) {
      const result = await deliverPullRequestWithVideo('p1');
      expect(result.prUrl).toBe('https://github.com/o/r/pull/7');
      expect(result.video).toMatchObject({ url: null, error: expect.stringContaining('could not be added') });
    }
    expect(readdirSync(videoDir()).filter((f) => f.endsWith('.webm'))).toHaveLength(1);
  });

  it('returns the open PR instead of creating a second one, without recording', () => {
    expect(createDeliveryPullRequest('p1').created).toBe(true);
    expect(createDeliveryPullRequest('p1')).toMatchObject({ created: false, prUrl: 'https://github.com/o/r/pull/7' });
    expect(ghCalls().match(/pr create/g)).toHaveLength(1);
    expect(existsSync(join(root, 'artifacts'))).toBe(false);
  });
});
