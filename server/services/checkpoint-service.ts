import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { eventBus } from '../engine/event-bus.js';
import { workerPool } from '../engine/worker-pool.js';
import { recalcPipelineStatus } from './pipeline-service.js';
import { closeActiveCycles } from './task-cycle-service.js';

export interface TaskCheckpoint {
  id: string;
  pipelineId: string;
  taskId: string;
  runId: string | null;
  label: string;
  gitSha: string;
  branchName: string;
  worktreePath: string | null;
  taskStatus: string;
  summary: string;
  createdAt: string;
}

interface CheckpointRow {
  id: string;
  pipeline_id: string;
  task_id: string;
  run_id: string | null;
  label: string;
  git_sha: string;
  branch_name: string;
  worktree_path: string | null;
  task_status: string;
  summary: string;
  created_at: string;
}

const VALID_SHA_RE = /^[0-9a-f]{7,40}$/i;

function toCheckpoint(row: CheckpointRow): TaskCheckpoint {
  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    taskId: row.task_id,
    runId: row.run_id ?? null,
    label: row.label,
    gitSha: row.git_sha,
    branchName: row.branch_name ?? '',
    worktreePath: row.worktree_path ?? null,
    taskStatus: row.task_status,
    summary: row.summary ?? '',
    createdAt: row.created_at,
  };
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    maxBuffer: 4 * 1024 * 1024,
  })
    .toString()
    .trim();
}

function resolveTaskGitDir(taskId: string): {
  task: {
    id: string;
    pipeline_id: string;
    name: string;
    agent_id: string;
    model: string;
    approval: string;
    status: string;
    stage: number;
    stage_id: string | null;
    input: string;
    worktree_path: string | null;
    working_dir: string | null;
    owned_paths_json?: string;
  };
  gitDir: string;
  isIsolatedWorktree: boolean;
} {
  const db = getDb();
  const task = db
    .prepare(
      'SELECT id, pipeline_id, name, agent_id, model, approval, status, stage, stage_id, input, worktree_path, working_dir, owned_paths_json FROM tasks WHERE id = ?',
    )
    .get(taskId) as
    | {
        id: string;
        pipeline_id: string;
        name: string;
        agent_id: string;
        model: string;
        approval: string;
        status: string;
        stage: number;
        stage_id: string | null;
        input: string;
        worktree_path: string | null;
        working_dir: string | null;
        owned_paths_json?: string;
      }
    | undefined;

  if (!task) throw new AppError(404, 'Task not found');

  const pipeline = db
    .prepare('SELECT working_dir FROM pipelines WHERE id = ?')
    .get(task.pipeline_id) as { working_dir: string } | undefined;

  const worktreeValid = Boolean(task.worktree_path && existsSync(task.worktree_path));
  const gitDir = worktreeValid
    ? task.worktree_path!
    : task.working_dir && existsSync(task.working_dir)
      ? task.working_dir
      : pipeline?.working_dir ?? '';

  if (!gitDir || !existsSync(gitDir)) {
    throw new AppError(400, 'Task working directory does not exist');
  }

  return { task, gitDir, isIsolatedWorktree: worktreeValid };
}

/**
 * Capture an immutable git checkpoint for a task without disturbing uncommitted work.
 * If the worktree is dirty (including untracked files), a temporary GIT_INDEX_FILE builds
 * a real single-parent snapshot commit (never touching `.git/index`) and pins it under
 * `refs/agentflow/checkpoints/<id>`.
 */
export function captureTaskCheckpoint(input: {
  pipelineId: string;
  taskId: string;
  taskName?: string;
  runId?: string | null;
  label: string;
  workingDir: string;
  taskStatus?: string;
  summary?: string;
}): TaskCheckpoint | null {
  if (!input.workingDir || !existsSync(input.workingDir)) return null;

  let headSha: string;
  let branchName: string;
  try {
    headSha = runGit(input.workingDir, ['rev-parse', 'HEAD']);
    branchName = runGit(input.workingDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  } catch {
    // Not a git repo or no commits yet
    return null;
  }

  if (!VALID_SHA_RE.test(headSha)) return null;

  const id = `chk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  let snapshotSha = headSha;
  let isDirtySnapshot = false;

  try {
    const status = runGit(input.workingDir, ['status', '--porcelain']);
    if (status.length > 0) {
      const tmpIndex = join(tmpdir(), `agentflow-chk-idx-${id}`);
      try {
        const envWithIndex = { ...process.env, GIT_INDEX_FILE: tmpIndex };
        execFileSync('git', ['read-tree', 'HEAD'], {
          cwd: input.workingDir,
          env: envWithIndex,
          stdio: 'pipe',
          maxBuffer: 4 * 1024 * 1024,
        });
        execFileSync('git', ['add', '-A'], {
          cwd: input.workingDir,
          env: envWithIndex,
          stdio: 'pipe',
          maxBuffer: 4 * 1024 * 1024,
        });
        const treeSha = execFileSync('git', ['write-tree'], {
          cwd: input.workingDir,
          env: envWithIndex,
          stdio: 'pipe',
          maxBuffer: 4 * 1024 * 1024,
        }).toString().trim();
        const commitSha = execFileSync(
          'git',
          [
            '-c', 'user.name=AgentFlow',
            '-c', 'user.email=agentflow@local',
            'commit-tree', treeSha, '-p', headSha,
            '-m', `agentflow-checkpoint: ${input.label.trim().slice(0, 120)}`,
          ],
          {
            cwd: input.workingDir,
            stdio: 'pipe',
            maxBuffer: 4 * 1024 * 1024,
          },
        ).toString().trim();
        if (VALID_SHA_RE.test(commitSha)) {
          snapshotSha = commitSha;
          isDirtySnapshot = true;
        }
      } finally {
        try {
          rmSync(tmpIndex, { force: true });
        } catch { /* ignore */ }
      }
    }
    // Pin ref so git gc never collects this snapshot
    runGit(input.workingDir, ['update-ref', `refs/agentflow/checkpoints/${id}`, snapshotSha]);
  } catch {
    // Fallback to HEAD SHA cleanly
  }

  const db = getDb();
  const now = new Date().toISOString();
  const summary =
    input.summary?.trim() ||
    (isDirtySnapshot
      ? `Snapshot of uncommitted workspace state on ${branchName} (${snapshotSha.slice(0, 7)})`
      : `Clean HEAD snapshot on ${branchName} (${snapshotSha.slice(0, 7)})`);

  db.prepare(`
    INSERT INTO task_checkpoints (
      id, pipeline_id, task_id, run_id, label, git_sha,
      branch_name, worktree_path, task_status, summary, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.pipelineId,
    input.taskId,
    input.runId ?? null,
    input.label.trim().slice(0, 140),
    snapshotSha,
    branchName.slice(0, 120),
    input.workingDir,
    input.taskStatus ?? 'running',
    summary.slice(0, 500),
    now,
  );

  const row = db.prepare('SELECT * FROM task_checkpoints WHERE id = ?').get(id) as CheckpointRow;
  const checkpoint = toCheckpoint(row);

  eventBus.emit('checkpoint:created', {
    taskId: input.taskId,
    pipelineId: input.pipelineId,
    taskName: input.taskName ?? input.taskId,
    status: checkpoint.taskStatus,
    checkpointId: checkpoint.id,
    label: checkpoint.label,
    gitSha: checkpoint.gitSha,
  });

  return checkpoint;
}

export function createManualCheckpoint(taskId: string, label?: string): TaskCheckpoint {
  const { task, gitDir } = resolveTaskGitDir(taskId);
  const checkpoint = captureTaskCheckpoint({
    pipelineId: task.pipeline_id,
    taskId: task.id,
    taskName: task.name,
    label: label?.trim() || `Manual Checkpoint (${new Date().toISOString().slice(11, 19)})`,
    workingDir: gitDir,
    taskStatus: task.status,
  });
  if (!checkpoint) {
    throw new AppError(400, 'Could not capture git checkpoint (directory may not have an initial git commit)');
  }
  return checkpoint;
}

export function listTaskCheckpoints(taskId: string): TaskCheckpoint[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY created_at DESC')
    .all(taskId) as CheckpointRow[];
  return rows.map(toCheckpoint);
}

/**
 * Time-travel rollback: restores the task's workspace back to the exact recorded checkpoint SHA
 * and resets the task status to `queued` so it can be re-run cleanly from that state.
 */
export function rollbackTaskToCheckpoint(
  taskId: string,
  checkpointId: string,
): { ok: true; checkpoint: TaskCheckpoint; gitSha: string } {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM task_checkpoints WHERE id = ? AND task_id = ?')
    .get(checkpointId, taskId) as CheckpointRow | undefined;

  if (!row) throw new AppError(404, 'Checkpoint not found for task');
  if (!VALID_SHA_RE.test(row.git_sha)) {
    throw new AppError(400, 'Checkpoint has an invalid git SHA');
  }

  const { task, gitDir, isIsolatedWorktree } = resolveTaskGitDir(taskId);
  if (task.status === 'running' || workerPool.isActive(taskId)) {
    throw new AppError(409, 'Cannot roll back a running task. Pause or stop it first.');
  }

  try {
    runGit(gitDir, ['cat-file', '-e', `${row.git_sha}^{commit}`]);
  } catch {
    throw new AppError(400, `Checkpoint commit ${row.git_sha.slice(0, 7)} no longer exists in repository`);
  }

  // Never redirect a checkpoint to the primary checkout after worktree cleanup.
  if (!row.worktree_path || !existsSync(row.worktree_path)
    || realpathSync(row.worktree_path) !== realpathSync(gitDir)
    || runGit(gitDir, ['rev-parse', '--abbrev-ref', 'HEAD']) !== row.branch_name) {
    throw new AppError(409, 'Checkpoint workspace or branch changed. Fork the checkpoint to restore it safely.');
  }
  const linked = runGit(gitDir, ['rev-parse', '--absolute-git-dir'])
    !== runGit(gitDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (isIsolatedWorktree && linked) {
    const siblings = db.prepare('SELECT id, status FROM tasks WHERE worktree_path = ? AND id != ?')
      .all(task.worktree_path, taskId) as Array<{ id: string; status: string }>;
    if (siblings.some((other) => other.status === 'running' || workerPool.isActive(other.id))) {
      throw new AppError(409, 'Another task is using this worktree.');
    }
    runGit(gitDir, ['reset', '--hard', row.git_sha]);
    runGit(gitDir, ['clean', '-fd']);
  } else {
    if (runGit(gitDir, ['status', '--porcelain'])) {
      throw new AppError(409, 'Shared checkout has uncommitted changes. Commit or stash them before rollback.');
    }
    runGit(gitDir, ['checkout', row.git_sha, '--', '.']);
  }

  try {
    closeActiveCycles(taskId, 'checkpoint_rollback');
  } catch { /* non-fatal in minimal test fixtures */ }

  db.prepare(
    "UPDATE tasks SET status = 'queued', iteration = 0, retry_count = 0, current_run_id = NULL, verification_status = 'none', heal_count = 0, resume_at = NULL WHERE id = ?",
  ).run(taskId);
  db.prepare("DELETE FROM memory WHERE pipeline_id = ? AND layer = 'cycle' AND key = ?")
    .run(task.pipeline_id, `task:${taskId}:last_gate_signature`);

  db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
    .run(
      task.pipeline_id,
      logTimestamp(),
      'warning',
      `[Checkpoint] Rolled back '${task.name}' to '${row.label}' (${row.git_sha.slice(0, 7)})`,
    );

  recalcPipelineStatus(task.pipeline_id);

  return {
    ok: true,
    checkpoint: toCheckpoint(row),
    gitSha: row.git_sha,
  };
}

/**
 * Fork from a checkpoint: creates a fresh git branch directly from the checkpoint SHA
 * and spawns a new isolated task on that branch with the operator's steering directive.
 */
export function forkTaskFromCheckpoint(input: {
  taskId: string;
  checkpointId: string;
  directive: string;
}): { ok: true; forkedTaskId: string; branchName: string; checkpoint: TaskCheckpoint } {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM task_checkpoints WHERE id = ? AND task_id = ?')
    .get(input.checkpointId, input.taskId) as CheckpointRow | undefined;

  if (!row) throw new AppError(404, 'Checkpoint not found for task');
  if (!VALID_SHA_RE.test(row.git_sha)) {
    throw new AppError(400, 'Checkpoint has an invalid git SHA');
  }

  const directive = input.directive.trim();
  if (!directive) throw new AppError(400, 'Fork directive cannot be empty');

  const { task, gitDir } = resolveTaskGitDir(input.taskId);
  const shortId = task.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'task';
  const branchName = `fork/${shortId}-${Date.now().toString(36)}`;

  try {
    runGit(gitDir, ['branch', branchName, row.git_sha]);
  } catch (err) {
    throw new AppError(
      400,
      `Failed to create fork branch from ${row.git_sha.slice(0, 7)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const maxSortRow = db
    .prepare('SELECT COALESCE(MAX(sort_order), -1) AS mx FROM tasks WHERE pipeline_id = ?')
    .get(task.pipeline_id) as { mx: number };

  const forkedTaskId = `t_fork_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const forkedName = `Fork: ${task.name.slice(0, 58)}`;
  const forkedInput = [
    `## Forked Execution from Checkpoint "${row.label}" (${row.git_sha.slice(0, 7)})`,
    `New direction from operator:`,
    directive,
    '',
    '### Original Task Brief',
    task.input.slice(0, 2500),
  ].join('\n');

  db.prepare(`
    INSERT INTO tasks (
      id, pipeline_id, name, agent_id, model, approval, status,
      stage, stage_id, input, original_input, current_input,
      sort_order, timeout_ms, task_type, source_task_id,
      use_worktree, branch, owned_paths_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, 1800000, 'spawned', ?, 1, ?, ?, ?)
  `).run(
    forkedTaskId,
    task.pipeline_id,
    forkedName,
    task.agent_id,
    task.model,
    task.approval,
    task.stage,
    task.stage_id,
    forkedInput,
    forkedInput,
    forkedInput,
    (maxSortRow.mx ?? -1) + 1,
    task.id,
    branchName,
    task.owned_paths_json ?? '[]',
    logTimestamp(),
  );

  db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
    .run(
      task.pipeline_id,
      logTimestamp(),
      'info',
      `[Checkpoint] Forked '${task.name}' from '${row.label}' (${row.git_sha.slice(0, 7)}) onto branch '${branchName}'`,
    );

  recalcPipelineStatus(task.pipeline_id);

  return {
    ok: true,
    forkedTaskId,
    branchName,
    checkpoint: toCheckpoint(row),
  };
}

/** Delete pinned `refs/agentflow/checkpoints/<id>` git refs for a task (best-effort) */
export function cleanupTaskCheckpointRefs(taskId: string, fallbackGitDir?: string | null): void {
  const db = getDb();
  let rows: Array<{ id: string; worktree_path: string | null }> = [];
  try {
    rows = db
      .prepare('SELECT id, worktree_path FROM task_checkpoints WHERE task_id = ?')
      .all(taskId) as Array<{ id: string; worktree_path: string | null }>;
  } catch {
    return;
  }
  for (const row of rows) {
    const dir = row.worktree_path && existsSync(row.worktree_path)
      ? row.worktree_path
      : fallbackGitDir && existsSync(fallbackGitDir)
        ? fallbackGitDir
        : null;
    if (!dir) continue;
    try {
      runGit(dir, ['update-ref', '-d', `refs/agentflow/checkpoints/${row.id}`]);
    } catch { /* ref may already be gone or dir non-git */ }
  }
}

/** Delete all pinned `refs/agentflow/checkpoints/<id>` git refs for a pipeline (best-effort) */
export function cleanupPipelineCheckpointRefs(pipelineId: string, fallbackGitDir?: string | null): void {
  const db = getDb();
  let rows: Array<{ id: string; worktree_path: string | null }> = [];
  try {
    rows = db
      .prepare('SELECT id, worktree_path FROM task_checkpoints WHERE pipeline_id = ?')
      .all(pipelineId) as Array<{ id: string; worktree_path: string | null }>;
  } catch {
    return;
  }
  for (const row of rows) {
    const dir = fallbackGitDir && existsSync(fallbackGitDir)
      ? fallbackGitDir
      : row.worktree_path && existsSync(row.worktree_path)
        ? row.worktree_path
        : null;
    if (!dir) continue;
    try {
      runGit(dir, ['update-ref', '-d', `refs/agentflow/checkpoints/${row.id}`]);
    } catch { /* best-effort */ }
  }
}
