import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { getDb } from '../db/connection.js';
import { resolvePackageRoot } from '../lib/runtime-paths.js';
import { claudeSandboxAuth } from './claude-sandbox-auth.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_SANDBOX_IMAGE = 'node:22-alpine';
export const DEFAULT_AGENT_SANDBOX_IMAGE = 'agentflow-sandbox:3.0';

export interface SandboxConfig {
  enabled: boolean;
  agentSandboxEnabled: boolean;
  image: string;
  agentImage: string;
  networkMode: 'none' | 'bridge';
  memoryLimit: string;
  cpuLimit: string;
}

const AGENT_CREDENTIALS = new Map<string, string[]>([
  ['claude', ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']],
  ['codex', ['CODEX_API_KEY', 'OPENAI_API_KEY']],
  ['gemini', ['GEMINI_API_KEY', 'GOOGLE_API_KEY']],
  ['agy', ['ANTIGRAVITY_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY']],
]);

export interface SandboxStatus extends SandboxConfig {
  claudeAuth: ReturnType<typeof claudeSandboxAuth> | 'unsupported_image';
  codexAuth: 'api_key' | 'login_file' | 'disabled' | 'missing_file' | 'unsupported_image';
  available: boolean;
  dockerVersion: string | null;
  agentImageReady: boolean;
  dockerfilePresent: boolean;
  reason?: string;
}

export interface SandboxBuildResult {
  ok: boolean;
  image: string;
  durationMs: number;
  output: string;
}

// Must start with alphanumeric character to prevent Docker CLI flag injection (e.g. --privileged, -v/:/host)
const SAFE_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,159}$/;
const SAFE_CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const SAFE_MEM_RE = /^\d+(m|g)$/i;
const SAFE_CPU_RE = /^\d+(\.\d+)?$/;
const UNSAFE_MOUNT_CHARS_RE = /[,"\r\n]/;

function assertSafeMountPath(pathStr: string, label: string): void {
  if (UNSAFE_MOUNT_CHARS_RE.test(pathStr)) {
    throw new Error(`${label} contains unsupported character for Docker --mount`);
  }
}

/**
 * Resolve a git worktree's shared `.git` common directory if `absWorkDir/.git` is a worktree
 * pointer file. Mounting the common git dir at the same path allows `git status`/`git commit`
 * to work cleanly inside an Agent Docker Sandbox.
 */
function resolveWorktreeGitCommonDir(absWorkDir: string): string | null {
  try {
    const dotGit = join(absWorkDir, '.git');
    if (!existsSync(dotGit) || !lstatSync(dotGit).isFile()) return null;
    const raw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: absWorkDir,
      stdio: 'pipe',
    }).toString().trim();
    if (!raw) return null;
    const resolved = realpathSync(resolve(absWorkDir, raw));
    if (!existsSync(resolved) || UNSAFE_MOUNT_CHARS_RE.test(resolved)) return null;
    return resolved;
  } catch {
    return null;
  }
}

/**
 * Safely resolve a symlinked `node_modules` directory ONLY if its real target is literally
 * named `node_modules` and lives inside the same repository root (never arbitrary host paths
 * such as `~/.ssh` or `/`).
 */
export function resolveSafeNodeModulesMount(absWorkDir: string): string | null {
  const nmPath = join(absWorkDir, 'node_modules');
  try {
    if (!existsSync(nmPath) || !lstatSync(nmPath).isSymbolicLink()) return null;
    const realNm = realpathSync(nmPath);
    if (!existsSync(realNm) || !lstatSync(realNm).isDirectory()) return null;
    if (basename(realNm) !== 'node_modules' || UNSAFE_MOUNT_CHARS_RE.test(realNm)) return null;

    // Determine allowed repo root via git common dir (works for both main checkouts and worktrees)
    const allowedRoots: string[] = [realpathSync(absWorkDir)];
    try {
      const commonRaw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
        cwd: absWorkDir,
        stdio: 'pipe',
      }).toString().trim();
      if (commonRaw) {
        const commonAbs = realpathSync(resolve(absWorkDir, commonRaw));
        allowedRoots.push(realpathSync(dirname(commonAbs)));
      }
    } catch { /* non-git dir: only allow targets strictly inside absWorkDir */ }

    const insideAllowedRoot = allowedRoots.some(
      (root) => realNm === join(root, 'node_modules') || realNm.startsWith(`${root}${sep}`),
    );
    return insideAllowedRoot ? realNm : null;
  } catch {
    return null;
  }
}

/** Extract only explicitly allowlisted LLM API credential env vars for spawning Docker safely */
export function extractAllowedAgentSandboxEnv(
  command: string,
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const key of ['CI', 'TERM', ...(AGENT_CREDENTIALS.get(command) ?? [])]) {
    const val = sourceEnv[key];
    if (val?.trim()) {
      picked[key] = val;
    }
  }
  // codex exec accepts CODEX_API_KEY for non-interactive runs.
  if (command === 'codex' && picked.OPENAI_API_KEY) {
    picked.CODEX_API_KEY ??= picked.OPENAI_API_KEY;
    delete picked.OPENAI_API_KEY;
  }
  return picked;
}

/** Only the server operator can opt in or choose the login location. Never read token contents. */
function resolveCodexAuth(image: string, env: Record<string, string | undefined>): {
  mode: SandboxStatus['codexAuth']; file?: string;
} {
  if (env.CODEX_API_KEY?.trim() || env.OPENAI_API_KEY?.trim()) return { mode: 'api_key' };
  if (process.env.AGENTFLOW_DOCKER_CODEX_LOGIN !== '1') return { mode: 'disabled' };
  if (image !== DEFAULT_AGENT_SANDBOX_IMAGE) return { mode: 'unsupported_image' };
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  const file = join(home, 'auth.json');
  if (isAbsolute(home) && !UNSAFE_MOUNT_CHARS_RE.test(file)) {
    try {
      const info = lstatSync(file);
      if (info.isFile() && info.size > 0) return { mode: 'login_file', file };
    } catch { /* Missing or inaccessible login file. */ }
  }
  return { mode: 'missing_file' };
}

function readSetting(key: string): string | undefined {
  try {
    const db = getDb();
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  } catch {
    return undefined;
  }
}

export function isAgentSandboxEnabled(): boolean {
  return readSetting('agent_sandbox_enabled') === 'true';
}

export function resolveSandboxDockerfilePath(): string {
  const pkgRoot = resolvePackageRoot(import.meta.url);
  const pkgPath = join(pkgRoot, 'docker', 'Dockerfile.sandbox');
  if (existsSync(pkgPath)) return pkgPath;
  return join(process.cwd(), 'docker', 'Dockerfile.sandbox');
}

export function getSandboxConfig(): SandboxConfig {
  const enabled = readSetting('sandbox_enabled') === 'true';
  const agentSandboxEnabled = readSetting('agent_sandbox_enabled') === 'true';
  const rawImage = (readSetting('sandbox_image') ?? 'node:22-alpine').trim();
  const rawAgentImage = (readSetting('agent_sandbox_image') ?? DEFAULT_AGENT_SANDBOX_IMAGE).trim();
  const rawNet = (readSetting('sandbox_network') ?? 'none').trim();
  const rawMem = (readSetting('sandbox_memory') ?? '2g').trim();
  const rawCpu = (readSetting('sandbox_cpus') ?? '2').trim();

  return {
    enabled,
    agentSandboxEnabled,
    image: SAFE_IMAGE_RE.test(rawImage) ? rawImage : 'node:22-alpine',
    agentImage: SAFE_IMAGE_RE.test(rawAgentImage) ? rawAgentImage : DEFAULT_AGENT_SANDBOX_IMAGE,
    networkMode: rawNet === 'bridge' ? 'bridge' : 'none',
    memoryLimit: SAFE_MEM_RE.test(rawMem) ? rawMem : '2g',
    cpuLimit: SAFE_CPU_RE.test(rawCpu) ? rawCpu : '2',
  };
}

let cachedDockerCheck: {
  checkedAt: number;
  available: boolean;
  version: string | null;
  agentImage: string;
  agentImageReady: boolean;
  reason?: string;
} | null = null;

export async function getDockerSandboxStatus(forceRefresh = false): Promise<SandboxStatus> {
  const config = getSandboxConfig();
  const codexAuth = resolveCodexAuth(config.agentImage, process.env).mode;
  const claudeMode = claudeSandboxAuth();
  const claudeAuth = claudeMode === 'keychain' && config.agentImage !== DEFAULT_AGENT_SANDBOX_IMAGE
    ? 'unsupported_image' : claudeMode;
  const dockerfilePresent = existsSync(resolveSandboxDockerfilePath());
  const now = Date.now();

  if (
    !forceRefresh
    && cachedDockerCheck
    && cachedDockerCheck.agentImage === config.agentImage
    && now - cachedDockerCheck.checkedAt < 15_000
  ) {
    return {
      ...config,
      codexAuth,
      claudeAuth,
      available: cachedDockerCheck.available,
      dockerVersion: cachedDockerCheck.version,
      agentImageReady: cachedDockerCheck.agentImageReady,
      dockerfilePresent,
      reason: cachedDockerCheck.reason,
    };
  }

  try {
    const { stdout } = await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}'], {
      timeout: 3_000,
    });
    const version = stdout.toString().trim();
    let agentImageReady = false;
    if (version) {
      try {
        await execFileAsync('docker', ['image', 'inspect', config.agentImage], { timeout: 3_000 });
        agentImageReady = true;
      } catch {
        agentImageReady = false;
      }
    }

    cachedDockerCheck = {
      checkedAt: now,
      available: Boolean(version),
      version: version || null,
      agentImage: config.agentImage,
      agentImageReady,
      reason: version ? undefined : 'Docker daemon did not report a server version',
    };
  } catch (err) {
    cachedDockerCheck = {
      checkedAt: now,
      available: false,
      version: null,
      agentImage: config.agentImage,
      agentImageReady: false,
      reason: err instanceof Error ? err.message.split('\n')[0] : 'Docker daemon unavailable',
    };
  }

  return {
    ...config,
    codexAuth,
    claudeAuth,
    available: cachedDockerCheck.available,
    dockerVersion: cachedDockerCheck.version,
    agentImageReady: cachedDockerCheck.agentImageReady,
    dockerfilePresent,
    reason: cachedDockerCheck.reason,
  };
}

let activeSandboxBuild: Promise<SandboxBuildResult> | null = null;

/** Build the CLI-equipped AgentFlow 3.0 Docker Sandbox image from `docker/Dockerfile.sandbox`. */
export function buildAgentSandboxImage(imageTag?: string): Promise<SandboxBuildResult> {
  if (activeSandboxBuild) return activeSandboxBuild;
  const config = getSandboxConfig();
  const tag = imageTag && SAFE_IMAGE_RE.test(imageTag.trim()) ? imageTag.trim() : config.agentImage;
  const dockerfilePath = resolveSandboxDockerfilePath();
  const start = Date.now();

  if (!existsSync(dockerfilePath)) {
    return Promise.resolve({
      ok: false,
      image: tag,
      durationMs: 0,
      output: `Dockerfile not found at ${dockerfilePath}`,
    });
  }

  const contextDir = dirname(dockerfilePath);
  const MAX_OUT = 32 * 1024;

  activeSandboxBuild = new Promise<SandboxBuildResult>((resolvePromise) => {
    let output = '';
    let timedOut = false;

    const proc = spawn('docker', ['build', '-f', dockerfilePath, '-t', tag, contextDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    proc.stdin.end();

    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, 10 * 60_000);

    const append = (chunk: Buffer) => {
      const str = chunk.toString('utf-8');
      output = (output + str).slice(-MAX_OUT);
    };
    proc.stdout.on('data', append);
    proc.stderr.on('data', append);

    proc.on('error', (err) => {
      clearTimeout(timer);
      activeSandboxBuild = null;
      cachedDockerCheck = null;
      resolvePromise({
        ok: false,
        image: tag,
        durationMs: Date.now() - start,
        output: `Docker build spawn failed: ${err.message}`,
      });
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      activeSandboxBuild = null;
      cachedDockerCheck = null;
      resolvePromise({
        ok: !timedOut && code === 0,
        image: tag,
        durationMs: Date.now() - start,
        output: timedOut ? `${output}\nDocker build timed out after 10 minutes`.trim() : output.trim(),
      });
    });
  });

  return activeSandboxBuild;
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
  assertSafeMountPath(absWorkDir, 'Workspace path');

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

  // Prevent host RCE via `.git/hooks` or `.git/config` writes inside sandboxed verification containers
  const localDotGit = join(absWorkDir, '.git');
  try {
    if (existsSync(localDotGit) && lstatSync(localDotGit).isDirectory()) {
      const hooksHost = join(localDotGit, 'hooks');
      const configHost = join(localDotGit, 'config');
      if (existsSync(hooksHost) && !UNSAFE_MOUNT_CHARS_RE.test(hooksHost)) {
        args.push('--mount', `type=bind,source=${hooksHost},target=/workspace/.git/hooks,readonly`);
      } else {
        args.push('--mount', 'type=tmpfs,destination=/workspace/.git/hooks,readonly,tmpfs-size=4096');
      }
      if (existsSync(configHost) && !UNSAFE_MOUNT_CHARS_RE.test(configHost)) {
        args.push('--mount', `type=bind,source=${configHost},target=/workspace/.git/config,readonly`);
      }
    }
  } catch { /* ignore */ }

  // If worktree has a verified repo-owned symlinked node_modules, mount its real target read-only
  const safeNm = resolveSafeNodeModulesMount(absWorkDir);
  if (safeNm) {
    args.push('--mount', `type=bind,source=${safeNm},target=/workspace/node_modules,readonly`);
  }

  if (options.containerName && SAFE_CONTAINER_RE.test(options.containerName)) {
    args.push('--name', options.containerName);
  }

  args.push(image, 'sh', '-lc', options.shellCommand);
  return args;
}

/**
 * AgentFlow 3.0 Agent-Level Docker Sandbox:
 * Builds hardened `docker run` args for executing a coding CLI agent (`claude`, `codex`,
 * `gemini`, `agy`) inside an isolated ephemeral container mounted strictly to the task's
 * worktree. Credentials are scoped to the selected CLI.
 */
export function buildAgentContainerArgs(options: {
  workingDir: string;
  command: string;
  cliArgs: string[];
  env?: Record<string, string | undefined>;
  interactiveStdin?: boolean;
  claudeLoginStdin?: boolean;
  config?: Partial<SandboxConfig>;
  containerName?: string;
  /** Mount the workspace and its git data read-only. */
  readOnlyWorkspace?: boolean;
}): string[] {
  const base = getSandboxConfig();
  const image = options.config?.agentImage && SAFE_IMAGE_RE.test(options.config.agentImage)
    ? options.config.agentImage
    : options.config?.image && SAFE_IMAGE_RE.test(options.config.image)
      ? options.config.image
      : base.agentImage;
  if (options.claudeLoginStdin && (options.command !== 'claude' || image !== DEFAULT_AGENT_SANDBOX_IMAGE)) {
    throw new Error('Claude Code login sharing requires the default AgentFlow sandbox image and Claude CLI.');
  }
  const memoryLimit = options.config?.memoryLimit && SAFE_MEM_RE.test(options.config.memoryLimit)
    ? options.config.memoryLimit
    : base.memoryLimit;
  const cpuLimit = options.config?.cpuLimit && SAFE_CPU_RE.test(options.config.cpuLimit)
    ? options.config.cpuLimit
    : base.cpuLimit;

  const absWorkDir = resolve(options.workingDir);
  assertSafeMountPath(absWorkDir, 'Workspace path');

  const readOnly = options.readOnlyWorkspace ? ',readonly' : '';

  const dockerArgs: string[] = [
    'run',
    '--rm',
    '--init',
  ];

  if (options.interactiveStdin || options.claudeLoginStdin) {
    dockerArgs.push('-i');
  }

  dockerArgs.push(
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '512',
    '--memory', memoryLimit,
    '--cpus', cpuLimit,
    // Agents require outbound HTTPS egress to reach LLM APIs
    '--network', 'bridge',
    '--tmpfs', '/tmp:rw,nosuid,size=1g',
    '--mount', `type=bind,source=${absWorkDir},target=/workspace${readOnly}`,
    '-w', '/workspace',
    '-e', 'HOME=/tmp',
  );

  // Harden `.git/hooks` and `.git/config` against container-to-host RCE:
  // Overlay hooks & config read-only so a compromised CLI agent can NEVER plant executable
  // git hooks or core.fsmonitor/core.sshCommand that execute on the host.
  const overlayReadOnlyGitGuards = (gitDirHost: string, gitDirTarget: string): void => {
    const hooksHost = join(gitDirHost, 'hooks');
    const configHost = join(gitDirHost, 'config');
    const hooksTarget = join(gitDirTarget, 'hooks');
    try {
      if (existsSync(hooksHost) && !UNSAFE_MOUNT_CHARS_RE.test(hooksHost)) {
        dockerArgs.push('--mount', `type=bind,source=${hooksHost},target=${hooksTarget},readonly`);
      } else if (!UNSAFE_MOUNT_CHARS_RE.test(hooksTarget)) {
        dockerArgs.push('--mount', `type=tmpfs,destination=${hooksTarget},readonly,tmpfs-size=4096`);
      }
      if (existsSync(configHost) && !UNSAFE_MOUNT_CHARS_RE.test(configHost)) {
        dockerArgs.push('--mount', `type=bind,source=${configHost},target=${join(gitDirTarget, 'config')},readonly`);
      }
    } catch { /* ignore */ }
  };

  // If running inside a git worktree, mount its shared git common dir at the identical path so git commands work
  const gitCommonDir = resolveWorktreeGitCommonDir(absWorkDir);
  if (gitCommonDir && gitCommonDir !== absWorkDir) {
    dockerArgs.push('--mount', `type=bind,source=${gitCommonDir},target=${gitCommonDir}${readOnly}`);
    if (!readOnly) overlayReadOnlyGitGuards(gitCommonDir, gitCommonDir);
  } else if (!readOnly) {
    const localDotGit = join(absWorkDir, '.git');
    try {
      if (existsSync(localDotGit) && lstatSync(localDotGit).isDirectory()) {
        overlayReadOnlyGitGuards(localDotGit, '/workspace/.git');
      }
    } catch { /* ignore */ }
  }

  // Safely mount verified repo-owned symlinked node_modules read-only
  const safeNm = readOnly ? null : resolveSafeNodeModulesMount(absWorkDir);
  if (safeNm) {
    dockerArgs.push('--mount', `type=bind,source=${safeNm},target=/workspace/node_modules,readonly`);
  }

  if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
    dockerArgs.push('--user', `${process.getuid()}:${process.getgid()}`);
  }

  // Forward ONLY allowlisted API credential key NAMES (`-e KEY`, never `-e KEY=SECRET` in argv!)
  // Docker inherits the secret value directly from the spawned process environment, keeping `ps aux` clean.
  const env = extractAllowedAgentSandboxEnv(options.command, options.env);
  for (const key of Object.keys(env)) dockerArgs.push('-e', key);

  if (options.command === 'codex') {
    const auth = resolveCodexAuth(image, env);
    if (auth.mode === 'unsupported_image') {
      throw new Error('Codex login sharing requires the default AgentFlow sandbox image. Use CODEX_API_KEY for custom images.');
    }
    if (auth.mode === 'missing_file') {
      throw new Error('Codex authentication required. Run codex login with file storage or set CODEX_API_KEY.');
    }
    // Keep the CLI state writable and disposable, outside /tmp for Codex helper binaries.
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    dockerArgs.push(
      '--tmpfs', `/run/codex:rw,nosuid,nodev,size=128m,uid=${uid},gid=${gid},mode=0700`,
      '-e', 'CODEX_HOME=/run/codex',
    );
    if (auth.file) {
      dockerArgs.push('--pull=never', '--mount', `type=bind,source=${auth.file},target=/run/codex/auth.json,readonly`);
    }
  }

  if (options.containerName && SAFE_CONTAINER_RE.test(options.containerName)) {
    dockerArgs.push('--name', options.containerName);
  }

  if (options.claudeLoginStdin) {
    // Keep the token out of Docker inspect and argv. The first line is reserved for
    // authentication, leaving the same stream available for interactive control.
    dockerArgs.push('--pull=never', '--entrypoint', '/bin/sh', image, '-c',
      'IFS= read -r CLAUDE_CODE_OAUTH_TOKEN || exit 1; export CLAUDE_CODE_OAUTH_TOKEN; exec /usr/local/bin/claude "$@"',
      'claude', ...options.cliArgs);
  } else {
    dockerArgs.push(image, options.command, ...options.cliArgs);
  }
  return dockerArgs;
}

/**
 * Execute a shell command inside an ephemeral hardened Docker container.
 * Always closes stdin immediately and enforces hard timeout with async `docker rm -f` cleanup.
 */
export function runCommandInDockerSandbox(
  shellCommand: string,
  workingDir: string,
  timeoutMs: number,
  signal?: AbortSignal,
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

    const terminate = () => {
      void execFileAsync('docker', ['rm', '-f', containerName], { timeout: 3_000 }).catch(() => { /* ignore */ });
      proc.kill('SIGKILL');
    };
    signal?.addEventListener('abort', terminate, { once: true });
    proc.once('close', () => signal?.removeEventListener('abort', terminate));
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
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
