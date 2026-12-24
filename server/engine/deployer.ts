import { execFile, spawn } from 'node:child_process';
import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { checkCommand } from '../safety/index.js';
import { eventBus } from './event-bus.js';
import { resolveBaseBranch } from './merge-train.js';
import { createTempWorktreeFromRef, getGitRoot } from './worktree-manager.js';

const execFileAsync = promisify(execFile);

const DEPLOY_TIMEOUT_MS = 20 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_CHARS = 8_000;
const HISTORY_LIMIT = 20;
/** The site has to answer `passes` times in a row within `windowMs`. */
export const HEALTH_CHECK = { windowMs: 3 * 60_000, intervalMs: 5_000, passes: 3 };

export interface DeployConfig {
  command: string;
  healthUrl: string;
  /** Text the page must contain. `{commit}` stands for the short hash of the deployed commit. */
  healthText: string;
  autoDeploy: boolean;
}

/**
 * `failed`: the command failed but the site still answers. `rolled_back`: the last healthy
 * version is live again. `down`: the site does not answer and could not be restored.
 * `unknown`: AgentFlow stopped before the result was known.
 */
export type DeploymentStatus =
  | 'queued' | 'deploying' | 'checking' | 'rolling_back'
  | 'healthy' | 'failed' | 'rolled_back' | 'down' | 'unknown';

export interface Deployment {
  id: string;
  pipelineId: string;
  commit: string | null;
  trigger: 'manual' | 'merge';
  status: DeploymentStatus;
  detail: string;
  output: string;
  createdAt: string;
  finishedAt: string | null;
}

interface DeploymentRow {
  id: string;
  pipeline_id: string;
  commit_sha: string | null;
  trigger_type: 'manual' | 'merge';
  status: DeploymentStatus;
  detail: string;
  output: string;
  created_at: string;
  finished_at: string | null;
}

const ACTIVE = "('queued', 'deploying', 'checking', 'rolling_back')";
/** Deployments of one repository run one after another. */
const queues = new Map<string, Promise<void>>();

export function getDeployConfig(pipelineId: string): DeployConfig | null {
  const row = getDb().prepare('SELECT * FROM deploy_configs WHERE pipeline_id = ?').get(pipelineId) as {
    command: string; health_url: string; health_text: string; auto_deploy: number;
  } | undefined;
  return row ? {
    command: row.command, healthUrl: row.health_url, healthText: row.health_text, autoDeploy: row.auto_deploy === 1,
  } : null;
}

export function saveDeployConfig(pipelineId: string, config: DeployConfig): DeployConfig {
  readPipeline(pipelineId);
  assertSafeCommand(config.command);
  getDb().prepare(`
    INSERT OR REPLACE INTO deploy_configs (pipeline_id, command, health_url, health_text, auto_deploy)
    VALUES (?, ?, ?, ?, ?)
  `).run(pipelineId, config.command, config.healthUrl, config.healthText, config.autoDeploy ? 1 : 0);
  return config;
}

export function listDeployments(pipelineId: string): Deployment[] {
  const rows = getDb().prepare(
    'SELECT * FROM deployments WHERE pipeline_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
  ).all(pipelineId, HISTORY_LIMIT) as DeploymentRow[];
  return rows.map((row) => ({
    id: row.id,
    pipelineId: row.pipeline_id,
    commit: row.commit_sha,
    trigger: row.trigger_type,
    status: row.status,
    detail: row.detail,
    output: row.output,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  }));
}

function readPipeline(pipelineId: string) {
  const pipeline = getDb().prepare('SELECT id, name, status, working_dir FROM pipelines WHERE id = ?')
    .get(pipelineId) as { id: string; name: string; status: string; working_dir: string } | undefined;
  if (!pipeline) throw new AppError(404, 'Pipeline not found');
  return pipeline;
}

function assertSafeCommand(command: string): void {
  const safety = checkCommand(command);
  if (!safety.allowed) {
    throw new AppError(400, `Blocked unsafe deploy command: ${safety.violations.map((v) => v.description).join('; ')}`);
  }
}

/** Deploy the current base branch in the background. Returns the new deployment, and a promise for its end. */
export function startDeployment(
  pipelineId: string,
  trigger: 'manual' | 'merge' = 'manual',
): { deployment: Deployment; finished: Promise<void> } {
  const db = getDb();
  const pipeline = readPipeline(pipelineId);
  const config = getDeployConfig(pipelineId);
  if (!config) throw new AppError(400, 'Set a deploy command and a health URL first');
  assertSafeCommand(config.command);
  if (trigger === 'manual' && db.prepare(`SELECT 1 FROM deployments WHERE pipeline_id = ? AND status IN ${ACTIVE}`).get(pipelineId)) {
    throw new AppError(409, 'A deployment of this pipeline is already running');
  }

  const root = realpathSync(getGitRoot(pipeline.working_dir));
  const id = `dep_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  db.prepare(`
    INSERT INTO deployments (id, pipeline_id, repo_root, health_url, trigger_type, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?)
  `).run(id, pipelineId, root, config.healthUrl, trigger, new Date().toISOString());

  const finished = (queues.get(root) ?? Promise.resolve())
    .then(() => deploy(id, pipeline, root, config))
    .catch((err: Error) => finish(id, pipeline, 'failed', `The deployment could not run: ${err.message.split('\n')[0]!.slice(0, 300)}`));
  queues.set(root, finished);
  void finished.finally(() => {
    if (queues.get(root) === finished) queues.delete(root);
  });
  return { deployment: listDeployments(pipelineId).find((item) => item.id === id)!, finished };
}

async function deploy(
  id: string,
  pipeline: ReturnType<typeof readPipeline>,
  root: string,
  config: DeployConfig,
): Promise<void> {
  const commit = await resolveCommit(pipeline.id, root);
  // Read before this deployment can become the latest healthy one.
  const previous = (getDb().prepare(`
    SELECT commit_sha FROM deployments WHERE repo_root = ? AND health_url = ? AND status = 'healthy'
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(root, config.healthUrl) as { commit_sha: string } | undefined)?.commit_sha;

  update(id, 'deploying', `Deploying ${short(commit)}.`, commit);
  const run = await runDeployCommand(id, pipeline.working_dir, root, commit, config.command);

  update(id, 'checking', `Checking ${config.healthUrl}.`);
  const problem = await checkHealth(config, commit);
  if (!problem) {
    if (run.ok) return finish(id, pipeline, 'healthy', `${short(commit)} is live.`);
    return finish(id, pipeline, 'failed', `${run.error} The site still answers, so nothing was rolled back.`);
  }
  // With an expected commit, a failed command leaves the old version up, and that is fine.
  if (!run.ok && config.healthText.includes('{commit}') && previous && !await checkHealth(config, previous)) {
    return finish(id, pipeline, 'failed', `${run.error} ${short(previous)} is still live.`);
  }

  const reason = `${run.ok ? '' : `${run.error} `}${problem}`;
  if (!previous) return finish(id, pipeline, 'down', `${reason} There is no earlier healthy version to go back to.`);
  if (previous === commit) {
    return finish(id, pipeline, 'down', `${reason} This version was healthy before, so going back would not help.`);
  }

  update(id, 'rolling_back', `${reason} Going back to ${short(previous)}.`);
  const back = await runDeployCommand(id, pipeline.working_dir, root, previous, config.command);
  const stillBroken = await checkHealth(config, previous);
  if (back.ok && !stillBroken) return finish(id, pipeline, 'rolled_back', `${reason} ${short(previous)} is live again.`);
  return finish(id, pipeline, 'down', `${reason} Going back to ${short(previous)} failed too: ${back.error || stillBroken}`);
}

/** The base branch on GitHub, or the local one in a repository without a remote. */
async function resolveCommit(pipelineId: string, root: string): Promise<string> {
  const base = resolveBaseBranch(pipelineId);
  const git = async (...args: string[]) => (await execFileAsync('git', args, {
    cwd: root, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })).stdout.trim();
  if (!(await git('remote')).split('\n').includes('origin')) {
    return git('rev-parse', '--verify', `refs/heads/${base}`);
  }
  await git('fetch', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`);
  return git('rev-parse', '--verify', `refs/remotes/origin/${base}`);
}

/** Run the command in a clean checkout of the commit. */
async function runDeployCommand(
  id: string,
  projectDir: string,
  root: string,
  commit: string,
  command: string,
): Promise<{ ok: boolean; error: string }> {
  const worktree = createTempWorktreeFromRef(projectDir, commit, `deploy-${id}`);
  try {
    // `npm ci` would empty the project's own node_modules through this link.
    const modules = join(worktree.path, 'node_modules');
    if (lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(modules);

    return await new Promise((resolve) => {
      const proc = spawn('sh', ['-c', command], {
        cwd: join(worktree.path, relative(root, realpathSync(projectDir))),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
        env: { ...process.env, DEPLOY_COMMIT: commit, PROJECT_DIR: projectDir },
      });
      proc.stdin.end();
      let output = `$ ${command}  (${short(commit)})\n`;
      const append = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-MAX_OUTPUT_CHARS); };
      proc.stdout.on('data', append);
      proc.stderr.on('data', append);

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-proc.pid!, 'SIGKILL'); } catch { /* already gone */ }
      }, DEPLOY_TIMEOUT_MS);
      const done = (ok: boolean, error: string) => {
        clearTimeout(timer);
        getDb().prepare('UPDATE deployments SET output = substr(output || ?, ?) WHERE id = ?')
          .run(`${stripVTControlCharacters(output).trim()}\n`, -2 * MAX_OUTPUT_CHARS, id);
        resolve({ ok, error });
      };
      proc.on('error', (err) => done(false, `The deploy command could not start: ${err.message}.`));
      // `exit`, not `close`: a command may leave a server running that keeps the output open.
      proc.on('exit', (code) => setTimeout(() => done(
        code === 0 && !timedOut,
        timedOut ? 'The deploy command took longer than 20 minutes.' : code === 0 ? '' : `The deploy command failed with exit code ${code}.`,
      ), 200));
    });
  } finally {
    worktree.cleanup();
  }
}

/** Returns what is wrong, or null when the site is healthy. */
async function checkHealth(config: DeployConfig, commit: string): Promise<string | null> {
  const text = config.healthText.replaceAll('{commit}', short(commit));
  const deadline = Date.now() + HEALTH_CHECK.windowMs;
  let passes = 0;
  let problem = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(config.healthUrl, {
        cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), headers: { 'cache-control': 'no-cache' },
      });
      const body = await res.text();
      problem = !res.ok ? `The site answered with HTTP ${res.status}.`
        : text && !body.includes(text) ? `The page does not contain "${text}".` : '';
    } catch (err) {
      const { cause, message } = err as Error & { cause?: { code?: string } };
      problem = `The site did not answer (${cause?.code ?? message}).`;
    }
    passes = problem ? 0 : passes + 1;
    if (passes >= HEALTH_CHECK.passes) return null;
    await new Promise((resolve) => setTimeout(resolve, HEALTH_CHECK.intervalMs));
  }
  return problem || 'The site did not stay healthy.';
}

function short(commit: string): string {
  return commit.slice(0, 7);
}

function update(id: string, status: DeploymentStatus, detail: string, commit?: string): void {
  getDb().prepare('UPDATE deployments SET status = ?, detail = ?, commit_sha = COALESCE(?, commit_sha) WHERE id = ?')
    .run(status, detail, commit ?? null, id);
}

function finish(id: string, pipeline: ReturnType<typeof readPipeline>, status: DeploymentStatus, detail: string): void {
  const db = getDb();
  update(id, status, detail);
  // The pipeline, and this deployment with it, may have been deleted meanwhile.
  if (!db.prepare('UPDATE deployments SET finished_at = ? WHERE id = ?').run(new Date().toISOString(), id).changes) return;
  db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
    .run(pipeline.id, logTimestamp(), status === 'healthy' ? 'success' : 'error', `[Deploy] ${detail}`);
  eventBus.emit(status === 'healthy' ? 'deploy:healthy' : 'deploy:problem', {
    pipelineId: pipeline.id, pipelineName: pipeline.name, status: pipeline.status, deploymentStatus: status, detail,
  });
}

export function setupDeployments(): void {
  getDb().prepare(`
    UPDATE deployments SET status = 'unknown', finished_at = ?,
      detail = 'AgentFlow stopped during this deployment. Check the site, then deploy again.'
    WHERE status IN ${ACTIVE}
  `).run(new Date().toISOString());

  eventBus.on('delivery:merged', ({ pipelineId }) => {
    if (!getDeployConfig(pipelineId)?.autoDeploy) return;
    try {
      startDeployment(pipelineId, 'merge');
    } catch (err) {
      getDb().prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
        .run(pipelineId, logTimestamp(), 'error', `[Deploy] Could not start: ${(err as Error).message}`);
    }
  });
}
