import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { checkCommand } from '../safety/index.js';
import { createTempWorktreeFromRef, type TempWorktreeInfo } from './worktree-manager.js';
import { eventBus } from './event-bus.js';

export interface PreviewSession {
  pipelineId: string;
  port: number;
  url: string;
  command: string;
  state: 'starting' | 'running' | 'stopped' | 'failed';
  startedAt: string;
  logs: string[];
}

interface InternalPreview extends PreviewSession {
  proc: ChildProcess;
  commit: string | null;
  worktree?: TempWorktreeInfo;
}

const activePreviews = new Map<string, InternalPreview>();
const startingPipelines = new Set<string>();
const reservedPorts = new Set<number>();
const MAX_PREVIEW_LOGS = 100;

function killPreviewGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch { /* already exited */ }
  }
  const escalate = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch { /* already exited */ }
  }, 3000);
  escalate.unref();
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function allocatePreviewPort(): Promise<number> {
  const usedPorts = new Set([
    ...Array.from(activePreviews.values()).map((p) => p.port),
    ...Array.from(reservedPorts),
  ]);
  for (let port = 4170; port <= 4199; port += 1) {
    if (usedPorts.has(port)) continue;
    reservedPorts.add(port);
    if (await isPortAvailable(port)) return port;
    reservedPorts.delete(port);
  }
  throw new AppError(503, 'No free preview ports available in range 4170-4199');
}

function detectPreviewCommand(workingDir: string): string {
  const pkgPath = join(workingDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { scripts?: Record<string, unknown> };
      if (pkg.scripts && typeof pkg.scripts.preview === 'string') return 'npm run preview';
      if (pkg.scripts && typeof pkg.scripts.dev === 'string') return 'npm run dev';
      if (pkg.scripts && typeof pkg.scripts.start === 'string') return 'npm start';
    } catch { /* fall through */ }
  }
  throw new AppError(400, 'No preview/dev/start script detected in package.json. Pass an explicit command.');
}

function toPublicSession(internal: InternalPreview): PreviewSession {
  return {
    pipelineId: internal.pipelineId,
    port: internal.port,
    url: internal.url,
    command: internal.command,
    state: internal.state,
    startedAt: internal.startedAt,
    logs: [...internal.logs],
  };
}

export function getPreviewStatus(pipelineId: string): PreviewSession | null {
  const existing = activePreviews.get(pipelineId);
  return existing ? toPublicSession(existing) : null;
}

export async function startPreviewServer(
  pipelineId: string,
  commandOverride?: string,
  verifiedWorktree?: TempWorktreeInfo,
): Promise<PreviewSession> {
  if (startingPipelines.has(pipelineId)) {
    throw new AppError(409, 'Preview server is already starting for this pipeline');
  }

  const db = getDb();
  const pipeline = db.prepare('SELECT id, name, status, working_dir, integration_branch FROM pipelines WHERE id = ?')
    .get(pipelineId) as { id: string; name: string; status: string; working_dir: string; integration_branch: string | null } | undefined;
  if (!pipeline) throw new AppError(404, 'Pipeline not found');

  if (!existsSync(pipeline.working_dir)) {
    throw new AppError(400, `Working directory does not exist: ${pipeline.working_dir}`);
  }

  let commit = verifiedWorktree?.ref ?? null;
  if (!commit && pipeline.integration_branch) {
    try {
      commit = execFileSync('git', ['rev-parse', '--verify', `refs/heads/${pipeline.integration_branch}`], {
        cwd: pipeline.working_dir, stdio: 'pipe',
      }).toString().trim();
    } catch {
      // Manual previews before the first merge can use the original workspace.
      if (pipeline.status === 'completed') throw new AppError(409, 'Integration branch unavailable');
    }
  }
  const existing = activePreviews.get(pipelineId);
  if (existing && !verifiedWorktree && existing.commit === commit) return toPublicSession(existing);

  startingPipelines.add(pipelineId);
  let port = 0;
  let worktree: TempWorktreeInfo | undefined;
  try {
    // Keep the preview pinned to the verified revision until the process exits.
    worktree = verifiedWorktree ?? (commit
      ? createTempWorktreeFromRef(pipeline.working_dir, commit, `preview-${pipelineId}`)
      : undefined);
    const workingDir = worktree?.path ?? pipeline.working_dir;
    const command = commandOverride?.trim() || detectPreviewCommand(workingDir);
    const safety = checkCommand(command);
    if (!safety.allowed) {
      const desc = safety.violations.map((v) => v.description).join('; ');
      throw new AppError(400, `Blocked unsafe preview command: ${desc}`);
    }
    port = await allocatePreviewPort();
    if (existing) stopPreviewServer(pipelineId);
    const url = `http://127.0.0.1:${port}`;

    const proc = spawn('sh', ['-c', command], {
      cwd: workingDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
      },
    });

    // Always close stdin on spawned non-interactive child processes
    proc.stdin?.end();

    const session: InternalPreview = {
      pipelineId,
      port,
      url,
      command,
      state: 'running',
      startedAt: new Date().toISOString(),
      logs: [],
      proc,
      commit,
      worktree,
    };

    const pushLog = (chunk: Buffer) => {
      const lines = chunk.toString().split('\n').filter(Boolean);
      for (const line of lines) {
        session.logs.push(line.slice(0, 500));
        if (session.logs.length > MAX_PREVIEW_LOGS) {
          session.logs.shift();
        }
      }
    };

    proc.stdout?.on('data', pushLog);
    proc.stderr?.on('data', pushLog);

    const cleanupSession = (state: 'stopped' | 'failed', errMsg?: string) => {
      if (errMsg) {
        session.logs.push(errMsg.slice(0, 500));
      }
      session.state = state;
      session.worktree?.cleanup();
      session.worktree = undefined;
      if (activePreviews.get(pipelineId) !== session) return;
      reservedPorts.delete(port);
      activePreviews.delete(pipelineId);
      try {
        getDb().prepare('UPDATE pipelines SET preview_url = NULL, preview_port = NULL WHERE id = ?').run(pipelineId);
      } catch { /* DB may be closed during shutdown */ }
      eventBus.emit('preview:status', {
        pipelineId,
        pipelineName: pipeline.name,
        status: pipeline.status,
        url: null,
        port: null,
        state,
      });
    };

    proc.on('error', (err) => {
      cleanupSession('failed', `Preview process error: ${err.message}`);
    });

    proc.on('exit', () => {
      cleanupSession('stopped');
    });

    activePreviews.set(pipelineId, session);
    db.prepare('UPDATE pipelines SET preview_url = ?, preview_port = ? WHERE id = ?')
      .run(url, port, pipelineId);

    eventBus.emit('preview:status', {
      pipelineId,
      pipelineName: pipeline.name,
      status: pipeline.status,
      url,
      port,
      state: 'running',
    });

    return toPublicSession(session);
  } catch (err) {
    // A caller supplying a verified worktree retains ownership until startup succeeds.
    if (!verifiedWorktree) worktree?.cleanup();
    if (port > 0) reservedPorts.delete(port);
    throw err;
  } finally {
    startingPipelines.delete(pipelineId);
  }
}

export function stopPreviewServer(pipelineId: string): { stopped: boolean } {
  const session = activePreviews.get(pipelineId);
  if (!session) {
    return { stopped: false };
  }
  killPreviewGroup(session.proc.pid);
  session.worktree?.cleanup();
  session.worktree = undefined;
  reservedPorts.delete(session.port);
  activePreviews.delete(pipelineId);
  try {
    getDb().prepare('UPDATE pipelines SET preview_url = NULL, preview_port = NULL WHERE id = ?').run(pipelineId);
  } catch { /* ignore */ }
  return { stopped: true };
}

export function stopAllPreviews(): void {
  for (const pipelineId of Array.from(activePreviews.keys())) {
    stopPreviewServer(pipelineId);
  }
}
