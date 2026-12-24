import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;
vi.mock('../server/db/connection.js', () => ({ getDb: () => testDb }));

const { getDeployConfig, HEALTH_CHECK, listDeployments, saveDeployConfig, setupDeployments, startDeployment } =
  await import('../server/engine/deployer.js');
const { eventBus } = await import('../server/engine/event-bus.js');
const { seedSafetyRules } = await import('../server/safety/index.js');

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

/** The "site" serves whatever the deploy command copied to live.txt. "broken" makes it answer 500. */
describe('deployments', () => {
  let template: string;
  let root: string;
  let repo: string;
  let server: Server;
  let url: string;

  const release = (content: string) => {
    writeFileSync(join(repo, 'site.txt'), content);
    git(repo, 'commit', '-am', `release ${content}`);
    git(repo, 'push', 'origin', 'main');
    return git(repo, 'rev-parse', 'HEAD');
  };
  const live = () => readFileSync(join(root, 'live.txt'), 'utf8');
  const configure = (extra = {}) => saveDeployConfig('p1', {
    command: `(cat site.txt; echo " $DEPLOY_COMMIT") > "${root}/live.txt"; ! grep -q exit1 site.txt`,
    healthUrl: url, healthText: '', autoDeploy: false, ...extra,
  });
  const deploy = async () => {
    await startDeployment('p1').finished;
    return listDeployments('p1')[0]!;
  };

  // Copying a prepared repository is much faster than running git for each test.
  beforeAll(() => {
    template = mkdtempSync(join(tmpdir(), 'af-deploy-template-'));
    const repo = join(template, 'repo');
    mkdirSync(join(repo, 'node_modules'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', 'keep'), '');
    git(template, 'init', '--bare', '-b', 'main', 'origin.git');
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@agentflow.dev');
    git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n.agentflow/\n');
    writeFileSync(join(repo, 'site.txt'), 'init');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'init');
    git(repo, 'remote', 'add', 'origin', '../origin.git');
  });
  afterAll(() => rmSync(template, { recursive: true, force: true }));

  beforeEach(async () => {
    Object.assign(HEALTH_CHECK, { windowMs: 250, intervalMs: 10 });
    testDb = createTestDb();
    root = mkdtempSync(join(tmpdir(), 'af-deploy-'));
    cpSync(template, root, { recursive: true });
    repo = join(root, 'repo');
    server = createServer((_req, res) => {
      const body = existsSync(join(root, 'live.txt')) ? live() : 'broken';
      res.statusCode = body.includes('broken') ? 500 : 200;
      res.end(body.replace(/[0-9a-f]{40}/, (sha) => sha.slice(0, 7)));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    testDb.prepare("INSERT INTO pipelines (id, name, status, created, working_dir, git_branch) VALUES ('p1', 'App', 'completed', 'now', ?, 'main')").run(repo);
    configure();
  });

  afterEach(() => {
    server.close();
    testDb.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('deploys the branch on GitHub from a clean checkout', async () => {
    const commit = release('v1');
    git(repo, 'commit', '--allow-empty', '-m', 'not pushed');
    writeFileSync(join(repo, 'site.txt'), 'uncommitted');
    configure({ command: `test ! -e node_modules && mkdir node_modules && cp site.txt "${root}/live.txt"` });
    expect(await deploy()).toMatchObject({ status: 'healthy', commit, trigger: 'manual' });
    expect(live()).toBe('v1');
    expect(existsSync(join(repo, 'node_modules', 'keep'))).toBe(true);
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('restores the last healthy version, more than once', async () => {
    const good = release('v1');
    await deploy();
    for (const bad of ['broken 1', 'broken 2']) {
      const commit = release(bad);
      const result = await deploy();
      expect(result).toMatchObject({ status: 'rolled_back', commit });
      expect(result.detail).toContain('HTTP 500');
      expect(live()).toContain(`v1 ${good}`);
    }
  });

  it('says that the site is down when there is nothing to go back to', async () => {
    release('broken');
    expect(await deploy()).toMatchObject({ status: 'down', detail: expect.stringContaining('no earlier healthy version') });
    release('v1');
    await deploy();
    server.close();
    server.closeAllConnections();
    expect(await deploy()).toMatchObject({ status: 'down', detail: expect.stringContaining('healthy before') });
  });

  it('does not roll back when the command fails and the site is fine', async () => {
    release('v1');
    await deploy();
    release('exit1');
    const result = await deploy();
    expect(result).toMatchObject({ status: 'failed', detail: expect.stringContaining('exit code 1') });
    expect(live()).toContain('exit1');
  });

  it('notices with {commit} that the old version is still answering', async () => {
    configure({ healthText: '{commit}' });
    release('v1');
    expect((await deploy()).status).toBe('healthy');
    release('v2');
    configure({ healthText: '{commit}', command: 'exit 4' });
    expect(await deploy()).toMatchObject({ status: 'failed', detail: expect.stringContaining('is still live') });
    configure({ healthText: '{commit}', command: 'true' });
    expect(await deploy()).toMatchObject({ status: 'rolled_back', detail: expect.stringContaining('does not contain') });
  });

  it('deploys after a merge only when that is on, one at a time', async () => {
    release('v1');
    setupDeployments();
    const merged = { pipelineId: 'p1', pipelineName: 'App', status: 'completed', prNumber: 1, prUrl: '', detail: '' };
    eventBus.emit('delivery:merged', merged);
    expect(listDeployments('p1')).toEqual([]);

    configure({ autoDeploy: true });
    eventBus.emit('delivery:merged', merged);
    expect(() => startDeployment('p1')).toThrow('already running');
    await vi.waitFor(() => expect(listDeployments('p1')[0]).toMatchObject({ status: 'healthy', trigger: 'merge' }), 5_000);
  });

  it('reports a deployment that a restart interrupted, and refuses unsafe commands', () => {
    testDb.prepare("INSERT INTO deployments (id, pipeline_id, repo_root, health_url, trigger_type, status, created_at) VALUES ('d', 'p1', '', '', 'manual', 'deploying', 'now')").run();
    setupDeployments();
    expect(listDeployments('p1')[0]!.status).toBe('unknown');

    seedSafetyRules();
    expect(() => configure({ command: 'rm -rf /' })).toThrow('unsafe');
    expect(getDeployConfig('p1')!.command).toContain('site.txt');
  });
});
