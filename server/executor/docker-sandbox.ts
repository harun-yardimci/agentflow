import { execFile, spawn } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getDb } from '../db/connection.js';

const execFileAsync = promisify(execFile);

export interface SandboxConfig {
  enabled: boolean;
  image: string;
  networkMode: 'none' | 'bridge';
  memoryLimit: string;
  cpuLimit: string;
}

export interface SandboxStatus extends SandboxConfig {
  available: boolean;
  dockerVersion: string | null;
  reason?: string;
}

// Must start with alphanumeric character to prevent Docker CLI flag injection (e.g. --privileged, -v/:/host)
const SAFE_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,159}$/;
const SAFE_CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const SAFE_MEM_RE = /^\d+(m|g)$/i;
const SAFE_CPU_RE = /^\d+(\.\d+)?$/;

function readSetting(key: string): string | undefined {
  try {
    const db = getDb();
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  } catch {
    return undefined;
  }
}

export function getSandboxConfig(): SandboxConfig {
  const enabled = readSetting('sandbox_enabled') === 'true';
  const rawImage = (readSetting('sandbox_image') ?? 'node:22-alpine').trim();
  const rawNet = (readSetting('sandbox_network') ?? 'none').trim();
  const rawMem = (readSetting('sandbox_memory') ?? '2g').trim();
  const rawCpu = (readSetting('sandbox_cpus') ?? '2').trim();

  return {
    enabled,
    image: SAFE_IMAGE_RE.test(rawImage) ? rawImage : 'node:22-alpine',
    networkMode: rawNet === 'bridge' ? 'bridge' : 'none',
    memoryLimit: SAFE_MEM_RE.test(rawMem) ? rawMem : '2g',
    cpuLimit: SAFE_CPU_RE.test(rawCpu) ? rawCpu : '2',
  };
}

let cachedDockerCheck: { checkedAt: number; available: boolean; version: string | null; reason?: string } | null = null;

export async function getDockerSandboxStatus(forceRefresh = false): Promise<SandboxStatus> {
  const config = getSandboxConfig();
  const now = Date.now();

  if (!forceRefresh && cachedDockerCheck && now - cachedDockerCheck.checkedAt < 15_000) {
    return {
      ...config,
      available: cachedDockerCheck.available,
      dockerVersion: cachedDockerCheck.version,
      reason: cachedDockerCheck.reason,
    };
  }

  try {
    const { stdout } = await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}'], {
      timeout: 3_000,
    });
    const version = stdout.toString().trim();

    cachedDockerCheck = {
      checkedAt: now,
      available: Boolean(version),
      version: version || null,
      reason: version ? undefined : 'Docker daemon did not report a server version',
    };
  } catch (err) {
    cachedDockerCheck = {
      checkedAt: now,
      available: false,
      version: null,
      reason: err instanceof Error ? err.message.split('\n')[0] : 'Docker daemon unavailable',
    };
  }

  return {
    ...config,
    available: cachedDockerCheck.available,
    dockerVersion: cachedDockerCheck.version,
    reason: cachedDockerCheck.reason,
  };
}

/**
 * Construct hardened `docker run` CLI arguments for running an ephemeral command
 * inside an isolated container mounted strictly to the task's workspace directory.
 */
export function buildDockerRunArgs(options: {
  workingDir: string;
  shellCommand: string;
  config?: Partial<SandboxConfig>;
  containerName?: string;
}): string[] {
  const base = getSandboxConfig();
  const image = options.config?.image && SAFE_IMAGE_RE.test(options.config.image)
    ? options.config.image
    : base.image;
  const networkMode = options.config?.networkMode === 'bridge' ? 'bridge' : (options.config?.networkMode ?? base.networkMode);
  const memoryLimit = options.config?.memoryLimit && SAFE_MEM_RE.test(options.config.memoryLimit)
    ? options.config.memoryLimit
    : base.memoryLimit;
  const cpuLimit = options.config?.cpuLimit && SAFE_CPU_RE.test(options.config.cpuLimit)
    ? options.config.cpuLimit
    : base.cpuLimit;

  const absWorkDir = resolve(options.workingDir);
  if (absWorkDir.includes(',')) {
    throw new Error('Workspace path contains unsupported comma character for Docker --mount');
  }

  const args = [
    'run',
    '--rm',
    '--init',
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '256',
    '--memory', memoryLimit,
    '--cpus', cpuLimit,
    '--network', networkMode,
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=512m',
    '--mount', `type=bind,source=${absWorkDir},target=/workspace`,
    '-w', '/workspace',
    '-e', 'CI=true',
    '-e', 'HOME=/tmp',
  ];

  // Match host UID/GID on POSIX to prevent root-owned files in /workspace
  if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
    args.push('--user', `${process.getuid()}:${process.getgid()}`);
  }

  // If worktree has a symlinked node_modules pointing outside worktree, mount its real target read-only
  const nmPath = join(absWorkDir, 'node_modules');
  try {
    if (existsSync(nmPath) && lstatSync(nmPath).isSymbolicLink()) {
      const realNm = realpathSync(nmPath);
      if (existsSync(realNm) && !realNm.includes(',')) {
        args.push('--mount', `type=bind,source=${realNm},target=/workspace/node_modules,readonly`);
      }
    }
  } catch { /* ignore symlink resolution failure */ }

  if (options.containerName && SAFE_CONTAINER_RE.test(options.containerName)) {
    args.push('--name', options.containerName);
  }

  args.push(image, 'sh', '-lc', options.shellCommand);
  return args;
}

/**
 * Execute a shell command inside an ephemeral hardened Docker container.
 * Always closes stdin immediately and enforces hard timeout with async `docker rm -f` cleanup.
 */
export function runCommandInDockerSandbox(
  shellCommand: string,
  workingDir: string,
  timeoutMs: number,
): Promise<{ status: 'passed' | 'failed' | 'timeout'; exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
  const start = Date.now();
  const containerName = `af_sbx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const args = buildDockerRunArgs({ workingDir, shellCommand, containerName });
  const MAX_BUF = 64 * 1024;

  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const proc = spawn('docker', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    proc.stdin.end();

    const timer = setTimeout(() => {
      timedOut = true;
      void execFileAsync('docker', ['rm', '-f', containerName], { timeout: 3_000 }).catch(() => { /* ignore */ });
      proc.kill('SIGKILL');
    }, Math.max(2_000, timeoutMs));

    proc.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_BUF) stdout += chunk.toString('utf-8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_BUF) stderr += chunk.toString('utf-8');
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({
        status: 'failed',
        exitCode: -1,
        stdout,
        stderr: `Docker sandbox spawn failed: ${err.message}`,
        durationMs: Date.now() - start,
      });
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolvePromise({
          status: 'timeout',
          exitCode: 124,
          stdout,
          stderr: `${stderr}\nDocker sandbox timed out after ${timeoutMs}ms`.trim(),
          durationMs: Date.now() - start,
        });
        return;
      }
      resolvePromise({
        status: code === 0 ? 'passed' : 'failed',
        exitCode: code,
        stdout,
        stderr,
        durationMs: Date.now() - start,
      });
    });
  });
}
