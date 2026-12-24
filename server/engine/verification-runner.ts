import { execFileSync, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { checkCommand } from '../safety/index.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { eventBus } from './event-bus.js';
import { fetchLoopbackSafely, runBrowserQaGate, saveGateArtifact } from './browser-qa-runner.js';
import { runReviewGate } from './review-gate.js';
import { isAutoWorktreeQaSpec, runWorktreeE2eQa } from './worktree-e2e-runner.js';
import { getDockerSandboxStatus, runCommandInDockerSandbox } from '../executor/docker-sandbox.js';

export type GateType = 'command' | 'git_clean_commit' | 'artifact_exists' | 'http_health' | 'browser_qa' | 'ai_review';

export interface VerificationGate {
  id: string;
  pipelineId: string;
  taskId: string | null;
  stageIndex: number | null;
  name: string;
  gateType: GateType;
  command: string;
  required: boolean;
  timeoutMs: number;
  sortOrder: number;
  enabled: boolean;
  createdAt: string;
}

export interface GateRunRecord {
  id: string;
  gateId: string;
  gateName?: string;
  gateType?: GateType;
  pipelineId: string;
  taskId: string;
  runId: string | null;
  attemptNumber: number;
  status: 'passed' | 'failed' | 'timeout' | 'skipped';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  createdAt: string;
  /** Model that ran an AI review. */
  modelUsed?: string | null;
  costUsd?: number;
}

export interface VerificationSummary {
  passed: boolean;
  requiredFailed: GateRunRecord[];
  optionalFailed: GateRunRecord[];
  runs: GateRunRecord[];
  totalGates: number;
}

interface GateRow {
  id: string;
  pipeline_id: string;
  task_id: string | null;
  stage_index: number | null;
  name: string;
  gate_type: string;
  command: string;
  required: number;
  timeout_ms: number;
  sort_order: number;
  enabled: number;
  created_at: string;
}

interface GateRunRow {
  id: string;
  gate_id: string;
  gate_name?: string;
  gate_type?: string;
  pipeline_id: string;
  task_id: string;
  run_id: string | null;
  attempt_number: number;
  status: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  duration_ms: number;
  created_at: string;
  model_used?: string | null;
  cost_usd?: number;
}

const MAX_GATE_OUTPUT = 32 * 1024;
const MAX_STREAM_BUFFER = 64 * 1024;
const DEFAULT_GATE_TIMEOUT_MS = 120_000;
const DEFAULT_REVIEW_TIMEOUT_MS = 900_000;

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch { /* process already exited */ }
  }
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_GATE_OUTPUT) return text;
  return '[TRUNCATED]\n' + text.slice(-MAX_GATE_OUTPUT);
}

function toGate(row: GateRow): VerificationGate {
  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    taskId: row.task_id ?? null,
    stageIndex: row.stage_index ?? null,
    name: row.name,
    gateType: (row.gate_type as GateType) || 'command',
    command: row.command ?? '',
    required: row.required !== 0,
    timeoutMs: row.timeout_ms ?? 120_000,
    sortOrder: row.sort_order ?? 0,
    enabled: row.enabled !== 0,
    createdAt: row.created_at,
  };
}

function toGateRun(row: GateRunRow): GateRunRecord {
  return {
    id: row.id,
    gateId: row.gate_id,
    gateName: row.gate_name,
    gateType: row.gate_type as GateType | undefined,
    pipelineId: row.pipeline_id,
    taskId: row.task_id,
    runId: row.run_id ?? null,
    attemptNumber: row.attempt_number,
    status: row.status as GateRunRecord['status'],
    exitCode: row.exit_code ?? null,
    stdout: row.stdout ?? '',
    stderr: row.stderr ?? '',
    durationMs: row.duration_ms ?? 0,
    createdAt: row.created_at,
    modelUsed: row.model_used ?? null,
    costUsd: row.cost_usd ?? 0,
  };
}

export function listPipelineGates(pipelineId: string): VerificationGate[] {
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM verification_gates WHERE pipeline_id = ? ORDER BY sort_order ASC, created_at ASC',
  ).all(pipelineId) as GateRow[];
  return rows.map(toGate);
}

export function createVerificationGate(input: {
  pipelineId: string;
  taskId?: string | null;
  stageIndex?: number | null;
  name: string;
  gateType: GateType;
  command?: string;
  required?: boolean;
  timeoutMs?: number;
  sortOrder?: number;
  enabled?: boolean;
}): VerificationGate {
  const db = getDb();
  const id = `gate_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const createdAt = new Date().toISOString();

  const trimmedCommand = input.command?.trim() ?? '';
  // An empty command or artifact list always passes, which would report unchecked work as verified.
  if (!trimmedCommand && (input.gateType === 'command' || input.gateType === 'artifact_exists')) {
    throw new AppError(400, `Gate '${input.name.trim()}' needs a ${input.gateType === 'command' ? 'command' : 'file path'}`);
  }
  if (input.gateType === 'command' && trimmedCommand) {
    const safety = checkCommand(trimmedCommand);
    if (!safety.allowed) {
      const desc = safety.violations.map((v) => v.description).join('; ');
      throw new AppError(400, `Blocked unsafe gate command: ${desc}`);
    }
  }

  db.prepare(`
    INSERT INTO verification_gates (
      id, pipeline_id, task_id, stage_index, name, gate_type,
      command, required, timeout_ms, sort_order, enabled, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.pipelineId,
    input.taskId ?? null,
    input.stageIndex ?? null,
    input.name.trim(),
    input.gateType,
    trimmedCommand,
    input.required === false ? 0 : 1,
    input.timeoutMs ?? (input.gateType === 'ai_review' ? DEFAULT_REVIEW_TIMEOUT_MS : DEFAULT_GATE_TIMEOUT_MS),
    input.sortOrder ?? 0,
    input.enabled === false ? 0 : 1,
    createdAt,
  );

  const row = db.prepare('SELECT * FROM verification_gates WHERE id = ?').get(id) as GateRow;
  return toGate(row);
}

export function deleteVerificationGate(gateId: string): boolean {
  const db = getDb();
  const res = db.prepare('DELETE FROM verification_gates WHERE id = ?').run(gateId);
  return res.changes > 0;
}

export function listTaskGateRuns(taskId: string): GateRunRecord[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT gr.*, vg.name AS gate_name, vg.gate_type AS gate_type
    FROM gate_runs gr
    LEFT JOIN verification_gates vg ON vg.id = gr.gate_id
    WHERE gr.task_id = ?
    ORDER BY gr.created_at DESC
    LIMIT 100
  `).all(taskId) as GateRunRow[];
  return rows.map(toGateRun);
}

/** Resolve all enabled gates that apply to a specific task (task-specific, stage-level, or pipeline-wide). */
export function resolveGatesForTask(pipelineId: string, taskId: string, stage: number): VerificationGate[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT * FROM verification_gates
    WHERE pipeline_id = ?
      AND enabled = 1
      AND (
        task_id = ?
        OR (task_id IS NULL AND stage_index IS NULL)
        OR (task_id IS NULL AND stage_index = ?)
      )
    ORDER BY sort_order ASC, created_at ASC
  `).all(pipelineId, taskId, stage) as GateRow[];
  return rows.map(toGate);
}

async function runCommandGate(
  command: string,
  workingDir: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: 'passed' | 'failed' | 'timeout'; exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
  const start = Date.now();
  const safety = checkCommand(command);
  if (!safety.allowed) {
    const desc = safety.violations.map((v) => v.description).join('; ');
    return {
      status: 'failed',
      exitCode: -1,
      stdout: '',
      stderr: `Blocked unsafe gate command: ${desc}`,
      durationMs: Date.now() - start,
    };
  }

  // AgentFlow 2.2: Run shell gate inside hardened ephemeral Docker container when sandbox is enabled & available
  const sbx = await getDockerSandboxStatus();
  signal?.throwIfAborted();
  if (sbx.enabled) {
    if (sbx.available) {
      return runCommandInDockerSandbox(command, workingDir, timeoutMs, signal);
    }
    return {
      status: 'failed', exitCode: -1, stdout: '', durationMs: Date.now() - start,
      stderr: `Verification sandbox requires Docker: ${sbx.reason ?? 'offline'}`,
    };
  }

  return new Promise((resolvePromise) => {
    const proc = spawn('sh', ['-c', command], {
      cwd: workingDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
      detached: true,
    });

    // Always close stdin for non-interactive child processes
    proc.stdin?.end();

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const terminate = () => {
      killProcessGroup(proc.pid, 'SIGTERM');
      killTimer = setTimeout(() => killProcessGroup(proc.pid, 'SIGKILL'), 3000);
      killTimer.unref();
    };
    signal?.addEventListener('abort', terminate, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.max(1000, timeoutMs));

    const appendCapped = (cur: string, chunk: Buffer): string => {
      if (cur.length >= MAX_STREAM_BUFFER) return cur;
      return cur + chunk.toString().slice(0, MAX_STREAM_BUFFER - cur.length);
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendCapped(stdout, chunk);
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendCapped(stderr, chunk);
    });

    const clearTimers = () => {
      signal?.removeEventListener('abort', terminate);
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    proc.on('error', (err) => {
      clearTimers();
      resolvePromise({
        status: 'failed',
        exitCode: -1,
        stdout: truncateOutput(stdout),
        stderr: truncateOutput(stderr || err.message),
        durationMs: Date.now() - start,
      });
    });

    proc.on('close', (code) => {
      clearTimers();
      const durationMs = Date.now() - start;
      if (timedOut) {
        resolvePromise({
          status: 'timeout',
          exitCode: code,
          stdout: truncateOutput(stdout),
          stderr: truncateOutput(stderr || `Gate command timed out after ${timeoutMs}ms`),
          durationMs,
        });
        return;
      }
      resolvePromise({
        status: code === 0 ? 'passed' : 'failed',
        exitCode: code,
        stdout: truncateOutput(stdout),
        stderr: truncateOutput(stderr),
        durationMs,
      });
    });
  });
}

function runGitCleanCommitGate(
  workingDir: string,
): { status: 'passed' | 'failed'; exitCode: number; stdout: string; stderr: string; durationMs: number } {
  const start = Date.now();
  try {
    const rawOut = execFileSync('git', ['status', '--porcelain'], {
      cwd: workingDir,
      stdio: 'pipe',
    }).toString();

    // Ignore AgentFlow's own runtime metadata directories (.agentflow/, .attachments/)
    const dirtyLines = rawOut
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .filter((line) => {
        const rel = line.slice(3).trim();
        return !rel.startsWith('.agentflow/') && rel !== '.agentflow' && !rel.startsWith('.attachments/') && rel !== '.attachments';
      });
    const statusOut = dirtyLines.join('\n');

    if (statusOut.length > 0) {
      return {
        status: 'failed',
        exitCode: 1,
        stdout: statusOut,
        stderr: `Uncommitted changes detected in worktree:\n${statusOut}\nRun \`git add -A && git commit -m "..."\` before completing.`,
        durationMs: Date.now() - start,
      };
    }

    const headSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: workingDir,
      stdio: 'pipe',
    }).toString().trim();

    return {
      status: 'passed',
      exitCode: 0,
      stdout: `Clean git working tree at HEAD ${headSha}`,
      stderr: '',
      durationMs: Date.now() - start,
    };
  } catch (err) {
    return {
      status: 'failed',
      exitCode: 1,
      stdout: '',
      stderr: `Git verification failed: ${(err as Error).message}`,
      durationMs: Date.now() - start,
    };
  }
}

function runArtifactExistsGate(
  spec: string,
  workingDir: string,
): { status: 'passed' | 'failed'; exitCode: number; stdout: string; stderr: string; durationMs: number } {
  const start = Date.now();
  const baseDir = resolve(workingDir);
  const paths = spec
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (paths.length === 0) {
    return {
      status: 'passed',
      exitCode: 0,
      stdout: 'No artifact paths specified',
      stderr: '',
      durationMs: Date.now() - start,
    };
  }

  const missing: string[] = [];
  const found: string[] = [];

  const realBase = existsSync(baseDir) ? realpathSync(baseDir) : baseDir;
  for (const relPath of paths) {
    const full = resolve(baseDir, relPath);
    if (full !== baseDir && !full.startsWith(baseDir + sep)) {
      missing.push(`${relPath} (blocked path traversal)`);
      continue;
    }
    if (existsSync(full)) {
      const realFull = realpathSync(full);
      if (realFull !== realBase && !realFull.startsWith(realBase + sep)) {
        missing.push(`${relPath} (blocked symlink escape)`);
        continue;
      }
      found.push(relPath);
    } else {
      missing.push(relPath);
    }
  }

  if (missing.length > 0) {
    return {
      status: 'failed',
      exitCode: 1,
      stdout: found.length > 0 ? `Found: ${found.join(', ')}` : '',
      stderr: `Missing required artifact(s): ${missing.join(', ')}`,
      durationMs: Date.now() - start,
    };
  }

  return {
    status: 'passed',
    exitCode: 0,
    stdout: `All required artifacts exist: ${found.join(', ')}`,
    stderr: '',
    durationMs: Date.now() - start,
  };
}

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const FATAL_RUNTIME_MARKERS = [
  '__vite_error_overlay',
  'Application error: a client-side exception',
  'Unhandled Runtime Error',
];

/**
 * Runtime HTTP health gate: probes a local preview/server URL with retries,
 * ensuring HTTP 2xx-3xx, non-empty response, and absence of dev fatal error overlays.
 * Strictly restricted to loopback hosts (localhost / 127.0.0.1 / ::1) to prevent SSRF.
 */
export async function runHttpHealthGate(
  urlSpec: string,
  timeoutMs: number,
): Promise<{ status: 'passed' | 'failed' | 'timeout'; exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
  const start = Date.now();
  const trimmed = urlSpec.trim();
  if (!trimmed) {
    return {
      status: 'failed',
      exitCode: 1,
      stdout: '',
      stderr: 'http_health gate requires a local URL (e.g. http://localhost:4170/)',
      durationMs: Date.now() - start,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      status: 'failed',
      exitCode: 1,
      stdout: '',
      stderr: `Invalid http_health URL: "${trimmed}"`,
      durationMs: Date.now() - start,
    };
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !LOCAL_HTTP_HOSTS.has(parsed.hostname)) {
    return {
      status: 'failed',
      exitCode: 1,
      stdout: '',
      stderr: `Blocked non-loopback http_health target: "${parsed.hostname}" (only localhost/127.0.0.1 allowed)`,
      durationMs: Date.now() - start,
    };
  }

  const deadline = start + Math.max(1_000, Math.min(timeoutMs, 20_000));
  let lastError = 'No response received';
  let lastStatus: number | null = null;

  while (Date.now() < deadline) {
    try {
      const remaining = Math.max(500, Math.min(3_000, deadline - Date.now()));
      const { response: res, finalUrl } = await fetchLoopbackSafely(parsed.toString(), remaining);
      lastStatus = res.status;
      const body = await res.text();

      if (res.status >= 200 && res.status < 400) {
        if (!body.trim()) {
          lastError = `HTTP ${res.status} returned an empty response body`;
        } else {
          const fatal = FATAL_RUNTIME_MARKERS.find((marker) => body.includes(marker));
          if (fatal) {
            return {
              status: 'failed',
              exitCode: 1,
              stdout: truncateOutput(body.slice(0, 1200)),
              stderr: `Runtime error overlay detected in HTTP ${res.status} response (${fatal})`,
              durationMs: Date.now() - start,
            };
          }
          return {
            status: 'passed',
            exitCode: 0,
            stdout: `HTTP ${res.status} OK from ${finalUrl} (${body.length} bytes)`,
            stderr: '',
            durationMs: Date.now() - start,
          };
        }
      } else {
        lastError = `HTTP ${res.status} ${res.statusText}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (lastError.includes('Blocked non-loopback redirect')) {
        return {
          status: 'failed',
          exitCode: 1,
          stdout: '',
          stderr: lastError,
          durationMs: Date.now() - start,
        };
      }
    }

    if (Date.now() + 350 < deadline) {
      await new Promise((r) => setTimeout(r, 350));
    } else {
      break;
    }
  }

  return {
    status: lastStatus === null ? 'timeout' : 'failed',
    exitCode: lastStatus ?? 124,
    stdout: '',
    stderr: `HTTP health probe failed for ${parsed.toString()}: ${lastError}`,
    durationMs: Date.now() - start,
  };
}

/**
 * Execute all enabled required pipeline-level verification gates against the merged integration workspace.
 */
export async function runPipelineFinalGates(
  pipelineId: string,
  workingDir: string,
): Promise<{
  passed: boolean;
  totalGates: number;
  failedGates: Array<{ name: string; gateType: GateType; status: string; error: string }>;
}> {
  // AI review judges one task's change, and every merged task has already passed it.
  const gates = listPipelineGates(pipelineId)
    .filter((g) => g.enabled && g.required && g.taskId === null && g.gateType !== 'ai_review');
  const failedGates: Array<{ name: string; gateType: GateType; status: string; error: string }> = [];

  for (const gate of gates) {
    let outcome: { status: 'passed' | 'failed' | 'timeout'; exitCode: number | null; stdout: string; stderr: string; durationMs: number };
    if (gate.gateType === 'git_clean_commit') {
      outcome = runGitCleanCommitGate(workingDir);
    } else if (gate.gateType === 'artifact_exists') {
      outcome = runArtifactExistsGate(gate.command, workingDir);
    } else if (gate.gateType === 'http_health') {
      outcome = await runHttpHealthGate(gate.command, gate.timeoutMs);
    } else if (gate.gateType === 'browser_qa') {
      outcome = isAutoWorktreeQaSpec(gate.command)
        ? await runWorktreeE2eQa({
            pipelineId,
            workingDir,
            commandSpec: gate.command,
            timeoutMs: gate.timeoutMs,
          })
        : await runBrowserQaGate({
            urlSpec: gate.command,
            pipelineId,
            timeoutMs: gate.timeoutMs,
          });
    } else {
      outcome = await runCommandGate(gate.command, workingDir, gate.timeoutMs);
    }

    if (outcome.status !== 'passed') {
      failedGates.push({
        name: gate.name,
        gateType: gate.gateType,
        status: outcome.status,
        error: (outcome.stderr || outcome.stdout || 'Gate failed').slice(0, 400),
      });
    }
  }

  return {
    passed: failedGates.length === 0,
    totalGates: gates.length,
    failedGates,
  };
}

/**
 * Execute all applicable verification gates for a task in its working directory.
 * Persists gate_runs, updates tasks.verification_status, logs outcomes, and emits SSE events.
 */
export async function runVerificationGatesForTask(options: {
  pipelineId: string;
  taskId: string;
  taskName: string;
  stage: number;
  workingDir: string;
  runId: string | null;
  attemptNumber: number;
  signal?: AbortSignal;
  recoverySource?: { taskId: string; taskName: string; stage: number };
}): Promise<VerificationSummary> {
  const db = getDb();
  const gates = resolveGatesForTask(options.pipelineId, options.taskId, options.stage);
  // A recovery runs in the repaired workspace. Run shared gates once and attribute
  // the original task's checks to that task, linked to the actual recovery run.
  const source = options.recoverySource;
  const sourceOnly = new Set<string>();
  if (source) {
    const covered = new Set(gates.map((gate) => gate.id));
    for (const gate of resolveGatesForTask(options.pipelineId, source.taskId, source.stage)) {
      if (covered.has(gate.id)) continue;
      gates.push(gate);
      sourceOnly.add(gate.id);
    }
  }

  // Reviews cost money, so run them last and only on work that passes every other check.
  gates.sort((a, b) => Number(a.gateType === 'ai_review') - Number(b.gateType === 'ai_review'));

  if (gates.length === 0) {
    db.prepare("UPDATE tasks SET verification_status = 'none' WHERE id = ?").run(options.taskId);
    return {
      passed: true,
      requiredFailed: [],
      optionalFailed: [],
      runs: [],
      totalGates: 0,
    };
  }

  db.prepare("UPDATE tasks SET verification_status = 'running' WHERE id = ?").run(options.taskId);

  const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');
  const insertRun = db.prepare(`
    INSERT INTO gate_runs (
      id, gate_id, pipeline_id, task_id, run_id, attempt_number,
      status, exit_code, stdout, stderr, duration_ms, created_at,
      model_used, tokens_used, cost_usd
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const runs: GateRunRecord[] = [];
  const requiredFailed: GateRunRecord[] = [];
  const optionalFailed: GateRunRecord[] = [];

  for (const gate of gates) {
    if (gate.gateType === 'ai_review' && requiredFailed.length > 0) break;
    const { taskId, taskName } = source && sourceOnly.has(gate.id) ? source : options;
    options.signal?.throwIfAborted();
    eventBus.emit('gate:started', {
      taskId,
      pipelineId: options.pipelineId,
      taskName,
      status: 'running',
      gateId: gate.id,
      gateName: gate.name,
      gateType: gate.gateType,
    });

    options.signal?.throwIfAborted();
    let outcome: {
      status: 'passed' | 'failed' | 'timeout';
      exitCode: number | null;
      stdout: string;
      stderr: string;
      durationMs: number;
      screenshotPath?: string;
      meta?: Record<string, unknown>;
      modelUsed?: string;
      tokensUsed?: number;
      costUsd?: number;
    };

    if (gate.gateType === 'git_clean_commit') {
      outcome = runGitCleanCommitGate(options.workingDir);
    } else if (gate.gateType === 'artifact_exists') {
      outcome = runArtifactExistsGate(gate.command, options.workingDir);
    } else if (gate.gateType === 'http_health') {
      outcome = await runHttpHealthGate(gate.command, gate.timeoutMs);
    } else if (gate.gateType === 'browser_qa') {
      outcome = isAutoWorktreeQaSpec(gate.command)
        ? await runWorktreeE2eQa({
            pipelineId: options.pipelineId,
            workingDir: options.workingDir,
            commandSpec: gate.command,
            timeoutMs: gate.timeoutMs,
          })
        : await runBrowserQaGate({
            urlSpec: gate.command,
            pipelineId: options.pipelineId,
            timeoutMs: gate.timeoutMs,
          });
    } else if (gate.gateType === 'ai_review') {
      outcome = await runReviewGate({
        pipelineId: options.pipelineId,
        taskId,
        gateId: gate.id,
        runId: options.runId,
        recoveredTaskId: source?.taskId === taskId ? undefined : source?.taskId,
        workingDir: options.workingDir,
        focus: gate.command,
        timeoutMs: gate.timeoutMs,
        signal: options.signal,
      });
    } else {
      outcome = await runCommandGate(gate.command, options.workingDir, gate.timeoutMs, options.signal);
    }

    options.signal?.throwIfAborted();
    const recordId = `grun_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const createdAt = new Date().toISOString();

    insertRun.run(
      recordId,
      gate.id,
      options.pipelineId,
      taskId,
      options.runId,
      options.attemptNumber,
      outcome.status,
      outcome.exitCode,
      outcome.stdout,
      outcome.stderr,
      outcome.durationMs,
      createdAt,
      outcome.modelUsed ?? null,
      outcome.tokensUsed ?? 0,
      outcome.costUsd ?? 0,
    );

    if (outcome.screenshotPath) {
      try {
        saveGateArtifact({
          gateRunId: recordId,
          pipelineId: options.pipelineId,
          taskId,
          kind: 'screenshot',
          filePath: outcome.screenshotPath,
          mimeType: 'image/png',
          meta: outcome.meta,
        });
      } catch { /* non-fatal */ }
    }

    const record: GateRunRecord = {
      id: recordId,
      gateId: gate.id,
      gateName: gate.name,
      gateType: gate.gateType,
      pipelineId: options.pipelineId,
      taskId,
      runId: options.runId,
      attemptNumber: options.attemptNumber,
      status: outcome.status,
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      durationMs: outcome.durationMs,
      createdAt,
      modelUsed: outcome.modelUsed ?? null,
      costUsd: outcome.costUsd ?? 0,
    };
    runs.push(record);

    if (outcome.status === 'passed') {
      insertLog.run(
        options.pipelineId,
        logTimestamp(),
        'success',
        `Gate '${gate.name}' passed for '${taskName}' (${outcome.durationMs}ms)`,
      );
      eventBus.emit('gate:passed', {
        taskId,
        pipelineId: options.pipelineId,
        taskName,
        status: 'passed',
        gateId: gate.id,
        gateName: gate.name,
        gateType: gate.gateType,
        durationMs: outcome.durationMs,
        exitCode: outcome.exitCode,
      });
    } else {
      if (gate.required) {
        requiredFailed.push(record);
      } else {
        optionalFailed.push(record);
      }
      insertLog.run(
        options.pipelineId,
        logTimestamp(),
        gate.required ? 'error' : 'warning',
        `Gate '${gate.name}' ${outcome.status} for '${taskName}' (exit ${outcome.exitCode ?? '?'})`,
      );
      eventBus.emit('gate:failed', {
        taskId,
        pipelineId: options.pipelineId,
        taskName,
        status: outcome.status,
        gateId: gate.id,
        gateName: gate.name,
        gateType: gate.gateType,
        durationMs: outcome.durationMs,
        exitCode: outcome.exitCode,
        error: (outcome.stderr || outcome.stdout).slice(0, 400),
      });
    }
  }

  options.signal?.throwIfAborted();
  const passed = requiredFailed.length === 0;
  db.prepare('UPDATE tasks SET verification_status = ? WHERE id = ?')
    .run(passed ? 'passed' : 'failed', options.taskId);

  return {
    passed,
    requiredFailed,
    optionalFailed,
    runs,
    totalGates: gates.length,
  };
}
