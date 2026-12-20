import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';

const execFileAsync = promisify(execFile);
import { recalcPipelineStatus } from '../services/pipeline-service.js';
import { checkDependenciesSatisfied, completeAndCascade } from '../services/task-service.js';
import {
  closeActiveCycles,
  queuePendingFollowUp,
} from '../services/task-cycle-service.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { eventBus } from './event-bus.js';
import { workerPool } from './worker-pool.js';
import { recoverDurableQueue } from './durable-queue.js';
import { serializeOverlappingTasks } from './scope-guard.js';
import { runWaveDynamicReplan } from './dynamic-replanner.js';
import { finalizePrFeedbackFixerTask } from '../services/pr-feedback-service.js';
import { runTask } from './task-runner.js';
import { runStageMergeTrain } from './merge-train.js';
import { createTempWorktreeFromRef, isGitRepo } from './worktree-manager.js';
import { runHttpHealthGate, runPipelineFinalGates } from './verification-runner.js';
import { startPreviewServer } from './preview-manager.js';
import { evaluateCondition, parseCondition } from '../services/condition-evaluator.js';
import { getProviderKey } from '../lib/provider-utils.js';

interface TaskRow {
  id: string;
  pipeline_id: string;
  name: string;
  agent_id: string;
  model: string;
  approval: string;
  status: string;
  stage: number;
  output: string | null;
}

/** Start a pipeline: enqueue all ready tasks (stage 0 or deps all done) */
export function startPipeline(pipelineId: string): { started: string[]; pending: string[]; blocked?: string } {
  const db = getDb();
  const pipeline = db.prepare('SELECT * FROM pipelines WHERE id = ?').get(pipelineId) as { id: string; name: string; status: string; delivery_status: string | null } | undefined;
  if (!pipeline) throw new Error(`Pipeline not found: ${pipelineId}`);

  // AgentFlow 3.0 Conflict-Aware Scheduler: auto-serialize queued siblings with overlapping ownedPaths
  try {
    serializeOverlappingTasks(pipelineId);
  } catch { /* non-fatal if task_deps/owned_paths absent in legacy test fixtures */ }

  const tasks = db.prepare('SELECT * FROM tasks WHERE pipeline_id = ? AND archived_at IS NULL ORDER BY stage, sort_order').all(pipelineId) as TaskRow[];
  const allDeps = db.prepare(
    `SELECT task_id, depends_on_task_id, condition FROM task_deps WHERE task_id IN (${tasks.map(() => '?').join(',') || "''"})`)
    .all(...tasks.map((t) => t.id)) as { task_id: string; depends_on_task_id: string; condition: string | null }[];

  const started: string[] = [];
  const pending: string[] = [];
  const skippedIds: string[] = [];

  const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');

  const run = db.transaction(() => {
    // Process in rounds to handle cascading skips
    let changed = true;
    const processed = new Set<string>();

    while (changed) {
      changed = false;
      for (const task of tasks) {
        // Handle pending_requeue on first pass only
        if (!processed.has('__requeue_' + task.id) && task.status === 'pending_requeue') {
          db.prepare('UPDATE tasks SET status = ?, iteration = 0, retry_count = 0, current_run_id = NULL WHERE id = ?')
            .run('queued', task.id);
          task.status = 'queued';
          processed.add('__requeue_' + task.id);
          insertLog.run(pipelineId, logTimestamp(), 'info',
            `'${task.name}' recovered from pending_requeue → queued`);
        }

        if (task.status !== 'queued' || processed.has(task.id)) continue;

        const taskDeps = allDeps.filter((d) => d.task_id === task.id);

        // Check if all dependencies are done (completed or skipped)
        const allDepsDone = taskDeps.length === 0 || taskDeps.every((d) => {
          const depTask = tasks.find((t) => t.id === d.depends_on_task_id);
          return depTask?.status === 'completed' || depTask?.status === 'skipped';
        });

        if (!allDepsDone) continue;

        // Evaluate conditions
        const conditionsMet = taskDeps.every((d) => {
          const cond = parseCondition(d.condition);
          if (!cond) return true;
          const depTask = tasks.find((t) => t.id === d.depends_on_task_id);
          return evaluateCondition(cond, depTask?.output ?? null, depTask?.status ?? '');
        });

        processed.add(task.id);

        if (!conditionsMet) {
          // Skip — conditions not met
          db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('skipped', task.id);
          task.status = 'skipped';
          skippedIds.push(task.id);
          insertLog.run(pipelineId, logTimestamp(), 'info',
            `'${task.name}' skipped — condition not met`);
          changed = true;
          continue;
        }

        // Task is ready to run — keep as queued, worker pool will start it
        if (task.approval === 'auto' || task.approval === 'on_error') {
          // task is already 'queued' in DB — no status update needed
          started.push(task.id);
          insertLog.run(pipelineId, logTimestamp(), 'info',
            `'${task.name}' → queued (ready)`);
        } else {
          db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('awaiting_approval', task.id);
          task.status = 'awaiting_approval';
          pending.push(task.id);
          insertLog.run(pipelineId, logTimestamp(), 'warning',
            `'${task.name}' → awaiting approval`);

          eventBus.emit('task:approval_needed', {
            taskId: task.id, pipelineId, taskName: task.name, status: 'awaiting_approval',
          });
        }
      }
    }

    recalcPipelineStatus(pipelineId);

    if (started.length > 0 || pending.length > 0) {
      insertLog.run(pipelineId, logTimestamp(), 'info', 'Pipeline started');
      eventBus.emit('pipeline:started', {
        pipelineId, pipelineName: pipeline.name, status: 'running',
      });
    }
  });

  run();

  // Enqueue started tasks into worker pool (outside transaction)
  for (const taskId of started) {
    const task = tasks.find((t) => t.id === taskId);
    workerPool.enqueue({
      taskId,
      pipelineId,
      taskName: task?.name ?? taskId,
      execute: () => runTask(taskId),
    });
  }

  // Pipeline has dispatched tasks — mark as running explicitly
  // (recalcPipelineStatus inside the transaction saw them as 'queued')
  if (started.length > 0) {
    db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(pipelineId);
  }

  // Build a reason when nothing could start
  let blocked: string | undefined;
  if (started.length === 0 && pending.length === 0) {
    const failedTasks = tasks.filter((t) => t.status === 'failed');
    const runningTasks = tasks.filter((t) => t.status === 'running');
    const allCompleted = tasks.every((t) => t.status === 'completed' || t.status === 'skipped');

    if (allCompleted && pipeline.delivery_status) {
      if (finalDeliveryInFlight.has(pipelineId)) {
        blocked = 'Final delivery already in progress.';
      } else {
        // Retry the failed/interrupted verification without rerunning the agents.
        db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(pipelineId);
        scheduleFinalDelivery(pipelineId);
      }
    } else if (allCompleted) {
      blocked = 'All tasks already completed.';
    } else if (failedTasks.length > 0) {
      const names = failedTasks.map((t) => t.name).join(', ');
      blocked = `${failedTasks.length} failed task(s) blocking the pipeline: ${names}. Retry them to continue.`;
    } else if (runningTasks.length > 0) {
      blocked = `${runningTasks.length} task(s) already running.`;
    } else {
      const queuedWithBlockedDeps = tasks.filter((t) => t.status === 'queued');
      if (queuedWithBlockedDeps.length > 0) {
        blocked = `${queuedWithBlockedDeps.length} queued task(s) waiting on incomplete dependencies.`;
      }
    }
  }

  return { started, pending, blocked };
}

/** Pause a pipeline: abort running tasks, reset to todo */
export function pausePipeline(pipelineId: string): number {
  const db = getDb();
  const tasks = db.prepare("SELECT * FROM tasks WHERE pipeline_id = ? AND status IN ('running', 'awaiting_approval')").all(pipelineId) as TaskRow[];

  // Abort all running tasks in worker pool
  workerPool.abortPipeline(pipelineId);

  const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');

  const run = db.transaction(() => {
    for (const task of tasks) {
      db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('queued', task.id);
      insertLog.run(pipelineId, logTimestamp(), 'info',
        `'${task.name}' paused → queued`);
    }
    db.prepare('UPDATE pipelines SET status = ? WHERE id = ?').run('paused', pipelineId);
    insertLog.run(pipelineId, logTimestamp(), 'warning', 'Pipeline paused');
  });

  run();
  return tasks.length;
}

/** Resume an approved task: enqueue it for execution */
export function resumeTask(taskId: string): void {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined;
  if (!task) throw new Error(`Task not found: ${taskId}`);

  if (task.status !== 'running' && task.status !== 'queued') {
    throw new Error(`Task ${taskId} is not in a resumable state (current: ${task.status})`);
  }

  workerPool.enqueue({
    taskId,
    pipelineId: task.pipeline_id,
    taskName: task.name,
    execute: () => runTask(taskId),
  });
}

/** Start a single queued task independently of pipeline run */
export function startSingleTask(
  taskId: string,
): { started: boolean; blocked?: string } {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined;
  if (!task) throw new Error(`Task not found: ${taskId}`);

  const startableStates = new Set(['queued', 'blocked', 'failed', 'rejected', 'auth_required']);
  if (!startableStates.has(task.status)) {
    throw new Error(`Task ${taskId} cannot be started (current: ${task.status})`);
  }

  const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');

  // If dependencies aren't ready, queue the task so cascade picks it up later
  const depCheck = checkDependenciesSatisfied(taskId);
  if (!depCheck.ok) {
    db.prepare(
      "UPDATE tasks SET status = ?, iteration = 0, retry_count = 0, heal_count = 0, verification_status = 'none', current_run_id = NULL, resume_at = NULL WHERE id = ?"
    ).run('queued', taskId);
    db.prepare("DELETE FROM memory WHERE pipeline_id = ? AND layer = 'cycle' AND key = ?")
      .run(task.pipeline_id, `task:${taskId}:last_gate_signature`);

    insertLog.run(task.pipeline_id, logTimestamp(), 'info',
      `'${task.name}' queued — waiting on: ${depCheck.pending.join(', ')}`);

    recalcPipelineStatus(task.pipeline_id);
    return {
      started: false,
      blocked: `Waiting on dependencies: ${depCheck.pending.join(', ')}`,
    };
  }

  db.prepare(
    "UPDATE tasks SET status = ?, iteration = 0, retry_count = 0, heal_count = 0, verification_status = 'none', current_run_id = NULL, resume_at = NULL WHERE id = ?"
  ).run('queued', taskId);
  db.prepare("DELETE FROM memory WHERE pipeline_id = ? AND layer = 'cycle' AND key = ?")
    .run(task.pipeline_id, `task:${taskId}:last_gate_signature`);

  insertLog.run(task.pipeline_id, logTimestamp(), 'info',
    `'${task.name}' started individually`);

  recalcPipelineStatus(task.pipeline_id);

  workerPool.enqueue({
    taskId,
    pipelineId: task.pipeline_id,
    taskName: task.name,
    execute: () => runTask(taskId),
  });

  // Ensure pipeline shows as running
  db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(task.pipeline_id);
  return { started: true };
}

/** Restart a task fresh — clears session history so it starts from scratch with potentially new model */
export function restartTaskFresh(taskId: string, model?: string, followUpPrompt?: string): void {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as (TaskRow & { iteration: number; max_iterations: number }) | undefined;
  if (!task) throw new Error(`Task not found: ${taskId}`);

  const restartableStates = new Set(['blocked', 'failed', 'rejected', 'completed', 'queued', 'auth_required']);
  if (!restartableStates.has(task.status)) {
    throw new Error(`Task ${taskId} cannot be restarted (current: ${task.status})`);
  }

  // Guard: all dependencies must be completed or skipped
  const depCheck = checkDependenciesSatisfied(taskId);
  if (!depCheck.ok) {
    throw new Error(`Cannot restart '${task.name}' — unsatisfied dependencies: ${depCheck.pending.join(', ')}`);
  }

  // Clear all execution runs' session_ids so runTask won't resume
  db.prepare(
    'UPDATE execution_runs SET session_id = NULL WHERE task_id = ?'
  ).run(taskId);
  try {
    db.prepare(
      'UPDATE execution_runs SET provider_session_id = NULL WHERE task_id = ?'
    ).run(taskId);
  } catch {
    // Older schemas may not have the column yet during migration windows.
  }
  closeActiveCycles(taskId, followUpPrompt?.trim() || 'restart_fresh');

  // Reset task state — keep as queued, worker pool will promote to running
  const updates: string[] = [
    'status = ?', 'iteration = 0', 'retry_count = 0', 'current_run_id = NULL',
    'heal_count = 0', "verification_status = 'none'", 'escalated_from_model = NULL',
    'output = NULL', 'tokens = NULL', 'duration = NULL',
    'worktree_path = NULL', 'worktree_status = \'none\'',
  ];
  const values: unknown[] = ['queued'];

  if (model) {
    updates.push('model = ?');
    values.push(model);
  }

  values.push(taskId);
  db.prepare(`UPDATE tasks SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  db.prepare("DELETE FROM memory WHERE pipeline_id = ? AND layer = 'cycle' AND key = ?")
    .run(task.pipeline_id, `task:${taskId}:last_gate_signature`);

  if (followUpPrompt?.trim()) {
    queuePendingFollowUp({
      taskId,
      content: followUpPrompt,
      agentId: task.agent_id,
      modelUsed: model ?? task.model,
      provider: getProviderKey(model ?? task.model),
    });
  }

  const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');
  insertLog.run(task.pipeline_id, logTimestamp(), 'info',
    `'${task.name}' restarted fresh${model ? ` with model ${model}` : ''}`);

  recalcPipelineStatus(task.pipeline_id);

  workerPool.enqueue({
    taskId,
    pipelineId: task.pipeline_id,
    taskName: task.name,
    execute: () => runTask(taskId, followUpPrompt),
  });

  // Ensure pipeline shows as running
  db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(task.pipeline_id);
}

/** Retry a failed/blocked task with optional user note */
export function retryTask(taskId: string, followUpPrompt?: string): void {
  const db = getDb();
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as (TaskRow & { iteration: number; max_iterations: number }) | undefined;
  if (!task) throw new Error(`Task not found: ${taskId}`);

  const retryableStates = new Set(['blocked', 'failed', 'rejected', 'completed', 'rate_limited', 'auth_required']);
  if (!retryableStates.has(task.status)) {
    throw new Error(`Task ${taskId} is not in a retryable state (current: ${task.status})`);
  }

  const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');

  // If dependencies aren't ready, queue the task so cascade picks it up later
  const depCheck = checkDependenciesSatisfied(taskId);
  if (!depCheck.ok) {
    db.prepare(
      "UPDATE tasks SET status = ?, iteration = 0, retry_count = 0, heal_count = 0, verification_status = 'none', current_run_id = NULL, resume_at = NULL WHERE id = ?"
    ).run('queued', taskId);
    db.prepare("DELETE FROM memory WHERE pipeline_id = ? AND layer = 'cycle' AND key = ?")
      .run(task.pipeline_id, `task:${taskId}:last_gate_signature`);

    if (followUpPrompt?.trim()) {
      queuePendingFollowUp({
        taskId,
        content: followUpPrompt,
        agentId: task.agent_id,
        modelUsed: task.model,
        provider: getProviderKey(task.model),
      });
    }

    insertLog.run(task.pipeline_id, logTimestamp(), 'info',
      `'${task.name}' queued for retry — waiting on: ${depCheck.pending.join(', ')}`);

    recalcPipelineStatus(task.pipeline_id);
    return;
  }

  // User-initiated retry always resets counters so it can proceed
  // Keep as queued — worker pool will promote to running when capacity available
  const updates: string[] = ['status = ?'];
  const values: unknown[] = ['queued'];

  // Reset iteration/retry/self-heal counters and clear stale output
  updates.push('iteration = 0', 'retry_count = 0', 'heal_count = 0', "verification_status = 'none'", 'current_run_id = NULL', 'resume_at = NULL');
  if (task.status === 'completed') {
    updates.push('output = NULL', 'tokens = NULL', 'duration = NULL');
  }

  values.push(taskId);
  db.prepare(`UPDATE tasks SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  db.prepare("DELETE FROM memory WHERE pipeline_id = ? AND layer = 'cycle' AND key = ?")
    .run(task.pipeline_id, `task:${taskId}:last_gate_signature`);

  if (followUpPrompt?.trim()) {
    queuePendingFollowUp({
      taskId,
      content: followUpPrompt,
      agentId: task.agent_id,
      modelUsed: task.model,
      provider: getProviderKey(task.model),
    });
  }

  insertLog.run(task.pipeline_id, logTimestamp(), 'info',
    `'${task.name}' retry #${task.iteration + 1}${followUpPrompt ? ' with guidance' : ''}`);

  recalcPipelineStatus(task.pipeline_id);

  // Pass followUpPrompt directly to runTask — don't store on task.user_note
  workerPool.enqueue({
    taskId,
    pipelineId: task.pipeline_id,
    taskName: task.name,
    execute: () => runTask(taskId, followUpPrompt),
  });

  // Ensure pipeline shows as running
  db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(task.pipeline_id);
}

/** Abort a specific running task */
export function abortTask(taskId: string): boolean {
  const db = getDb();
  const aborted = workerPool.abort(taskId);

  if (aborted) {
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined;
    if (task) {
      db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('blocked', taskId);

      const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');
      insertLog.run(task.pipeline_id, logTimestamp(), 'warning',
        `'${task.name}' aborted by user`);

      recalcPipelineStatus(task.pipeline_id);

      eventBus.emit('task:blocked', {
        taskId, pipelineId: task.pipeline_id, taskName: task.name, status: 'blocked',
        reason: 'Aborted by user',
      });
    }
  }

  return aborted;
}

export interface TaskLiveDiffResult {
  taskId: string;
  workingDir: string;
  branch: string | null;
  changedFilesCount: number;
  changedFiles: string[];
  diffStat: string;
  diff: string;
  truncated: boolean;
  capturedAt: string;
}

/**
 * Inspect the live working-tree git diff for a running (or recently run) task worktree
 * so operators can observe mutations in real time and steer mid-run if needed.
 */
export async function getTaskLiveDiff(taskId: string): Promise<TaskLiveDiffResult> {
  const db = getDb();
  const task = db
    .prepare('SELECT id, pipeline_id, branch, worktree_path, use_worktree FROM tasks WHERE id = ?')
    .get(taskId) as {
      id: string;
      pipeline_id: string;
      branch: string | null;
      worktree_path: string | null;
      use_worktree: number | null;
    } | undefined;
  if (!task) throw new AppError(404, 'Task not found');

  const pipeline = db
    .prepare('SELECT working_dir FROM pipelines WHERE id = ?')
    .get(task.pipeline_id) as { working_dir: string } | undefined;

  // For isolated worktree tasks, never fall back to the unrelated main repository working_dir
  // when the task's worktree hasn't been created yet or was already cleaned up.
  const usesIsolatedWorktree = task.use_worktree !== 0;
  const workingDir = task.worktree_path && existsSync(task.worktree_path)
    ? task.worktree_path
    : (!usesIsolatedWorktree ? (pipeline?.working_dir ?? '') : '');

  if (!workingDir || !existsSync(workingDir)) {
    return {
      taskId,
      workingDir,
      branch: task.branch,
      changedFilesCount: 0,
      changedFiles: [],
      diffStat: '',
      diff: '',
      truncated: false,
      capturedAt: new Date().toISOString(),
    };
  }

  const safeGitPrefix = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];

  let branch = task.branch;
  try {
    const { stdout } = await execFileAsync('git', [...safeGitPrefix, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: workingDir,
      timeout: 4_000,
    });
    const resolved = stdout.toString().trim();
    if (resolved) branch = resolved;
  } catch { /* non-git dir */ }

  let changedFiles: string[] = [];
  try {
    const { stdout } = await execFileAsync('git', [...safeGitPrefix, 'status', '--porcelain', '-uall'], {
      cwd: workingDir,
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    changedFiles = stdout
      .toString()
      .split('\n')
      .filter((l) => l.length >= 4)
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
  } catch { /* ignore */ }

  let diffStat = '';
  try {
    const { stdout } = await execFileAsync('git', [...safeGitPrefix, 'diff', '--stat', 'HEAD'], {
      cwd: workingDir,
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
    diffStat = stdout.toString().trim();
  } catch { /* ignore */ }

  let rawDiff = '';
  try {
    const { stdout } = await execFileAsync('git', [...safeGitPrefix, 'diff', 'HEAD'], {
      cwd: workingDir,
      timeout: 8_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    rawDiff = stdout.toString();
  } catch { /* ignore */ }

  const MAX_DIFF_CHARS = 48_000;
  const truncated = rawDiff.length > MAX_DIFF_CHARS;
  const diff = truncated ? `${rawDiff.slice(0, MAX_DIFF_CHARS)}\n\n... [diff truncated at 48KB]` : rawDiff;

  return {
    taskId,
    workingDir,
    branch,
    changedFilesCount: changedFiles.length,
    changedFiles: changedFiles.slice(0, 60),
    diffStat,
    diff,
    truncated,
    capturedAt: new Date().toISOString(),
  };
}

export interface SteerTaskResult {
  taskId: string;
  wasRunning: boolean;
  status: string;
  summary: string;
}

/**
 * Mid-Run Interrupt & Steer:
 * Injects an urgent operator steering directive into a task's active cycle, interrupts any
 * currently running CLI attempt cleanly WITHOUT marking the task blocked or losing its
 * worktree/session, and immediately re-enqueues execution with the new guidance.
 */
export function steerTaskMidRun(
  taskId: string,
  directive: string,
  options?: { autoStart?: boolean },
): SteerTaskResult {
  const cleanDirective = directive.trim();
  if (!cleanDirective) {
    throw new AppError(400, 'Steering directive cannot be empty');
  }

  const db = getDb();
  const task = db
    .prepare('SELECT id, pipeline_id, name, agent_id, model, status FROM tasks WHERE id = ?')
    .get(taskId) as {
      id: string;
      pipeline_id: string;
      name: string;
      agent_id: string;
      model: string;
      status: string;
    } | undefined;

  if (!task) throw new AppError(404, `Task not found: ${taskId}`);

  const steerPrompt = [
    '## Operator Mid-Run Steering Directive (HIGHEST PRIORITY)',
    'The human operator inspected your live worktree progress and interrupted the previous attempt to steer your approach:',
    '',
    cleanDirective,
    '',
    'Follow this updated direction immediately while preserving any valid work already on disk in this worktree.',
  ].join('\n');

  queuePendingFollowUp({
    taskId,
    content: steerPrompt,
    agentId: task.agent_id,
    modelUsed: task.model,
    provider: getProviderKey(task.model),
  });

  const isRunningInPool = workerPool.isRunning(taskId);
  const wasRunning = isRunningInPool || task.status === 'running';
  if (wasRunning) {
    db.prepare(
      "UPDATE tasks SET status = 'queued', iteration = MAX(0, iteration - 1), current_run_id = NULL, verification_status = 'none', resume_at = NULL WHERE id = ?",
    ).run(taskId);
  } else if (
    ['blocked', 'failed', 'rejected', 'completed', 'awaiting_approval', 'rate_limited', 'auth_required', 'skipped'].includes(task.status)
  ) {
    db.prepare(
      "UPDATE tasks SET status = 'queued', iteration = 0, retry_count = 0, current_run_id = NULL, resume_at = NULL WHERE id = ?",
    ).run(taskId);
  }

  db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
    .run(
      task.pipeline_id,
      logTimestamp(),
      'info',
      `[Steer] Operator steered '${task.name}'${wasRunning ? ' mid-run (interrupted & resumed on same worktree)' : ''}: ${cleanDirective.slice(0, 140)}`,
    );

  recalcPipelineStatus(task.pipeline_id);

  const depCheck = checkDependenciesSatisfied(taskId);
  const shouldDispatch = options?.autoStart !== false && depCheck.ok;
  const steeredJob = {
    taskId,
    pipelineId: task.pipeline_id,
    taskName: task.name,
    execute: () => runTask(taskId, steerPrompt),
  };

  if (isRunningInPool) {
    // Wait strictly for Attempt #1 to terminate and persist session_id before launching Attempt #2
    workerPool.interruptAndRequeueForSteering(taskId, shouldDispatch ? steeredJob : undefined);
    if (shouldDispatch) {
      db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(task.pipeline_id);
    }
  } else if (shouldDispatch) {
    workerPool.enqueue(steeredJob);
    db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(task.pipeline_id);
  }

  return {
    taskId,
    wasRunning,
    status: depCheck.ok ? 'queued' : 'waiting_deps',
    summary: wasRunning
      ? `Interrupted '${task.name}' cleanly and scheduled steered continuation on existing worktree.`
      : `Queued '${task.name}' with operator steering directive.`,
  };
}

/** Orphan & durable queue recovery: reclaim stale leases + running tasks on startup, then auto-resume */
export function recoverOrphans(): number {
  const db = getDb();
  // Clear any stale preview server pointers left behind by an unclean shutdown
  try {
    db.prepare('UPDATE pipelines SET preview_url = NULL, preview_port = NULL WHERE preview_url IS NOT NULL OR preview_port IS NOT NULL').run();
  } catch { /* older schema without preview columns */ }

  // Reset any pending_requeue tasks first
  const requeueRows = db.prepare("SELECT id, pipeline_id, name FROM tasks WHERE status = 'pending_requeue'")
    .all() as Array<{ id: string; pipeline_id: string; name: string }>;
  if (requeueRows.length > 0) {
    const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');
    db.transaction(() => {
      for (const task of requeueRows) {
        db.prepare("UPDATE tasks SET status = 'queued', current_run_id = NULL WHERE id = ?").run(task.id);
        insertLog.run(task.pipeline_id, logTimestamp(), 'warning', `'${task.name}' recovered from pending_requeue → queued`);
      }
    })();
  }

  const report = recoverDurableQueue({
    activeTaskIds: new Set(workerPool.getRunningTaskIds()),
    startupMode: true,
    resumePipeline: (pid) => startPipeline(pid),
  });

  const totalRecovered = report.recoveredTasks + requeueRows.length;
  if (totalRecovered > 0 || report.expiredLeases > 0 || report.resumedTaskIds.length > 0) {
    console.log(
      `[DurableQueue] Recovered ${totalRecovered} task(s), ${report.expiredLeases} expired lease(s), auto-resumed ${report.resumedTaskIds.length} task(s)`,
    );
  }

  return totalRecovered;
}

const finalDeliveryInFlight = new Set<string>();

function scheduleFinalDelivery(pipelineId: string): void {
  void runAutonomousFinalDelivery(pipelineId).catch((err) => {
    console.error('[Delivery] Final verification failed', err);
    const db = getDb();
    if (db.open) db.prepare(`
      UPDATE pipelines SET status = 'blocked', delivery_status = 'failed'
      WHERE id = ? AND delivery_status = 'verifying' AND status = 'running'
    `).run(pipelineId);
  });
}

function hasPreviewableScript(workingDir: string): boolean {
  const pkgPath = join(workingDir, 'package.json');
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { scripts?: Record<string, unknown> };
    return Boolean(
      pkg.scripts && (
        typeof pkg.scripts.preview === 'string'
        || typeof pkg.scripts.dev === 'string'
        || typeof pkg.scripts.start === 'string'
      ),
    );
  } catch {
    return false;
  }
}

/**
 * AgentFlow 2.1 End-to-End Autonomous Delivery Loop:
 * Triggered automatically when an autopilot Factory completes all tasks:
 *  1. Runs final Auto-Merge Train across completed branches
 *  2. Runs Final Integration Verification (all required pipeline gates)
 *  3. Auto-boots Live Preview + HTTP health probe if a web/server script exists
 *  4. Publishes Delivery Summary to the shared Blackboard & emits `factory:delivered`
 */
export async function runAutonomousFinalDelivery(
  pipelineId: string,
  options?: { skipPreview?: boolean },
): Promise<{
  integrationBranch: string | null;
  finalGatesPassed: boolean;
  failedGateNames: string[];
  previewUrl: string | null;
  previewHealthy: boolean | null;
  summary: string;
}> {
  if (finalDeliveryInFlight.has(pipelineId)) {
    return {
      integrationBranch: null,
      finalGatesPassed: false,
      failedGateNames: ['delivery_in_progress'],
      previewUrl: null,
      previewHealthy: null,
      summary: 'Final delivery already in progress',
    };
  }

  finalDeliveryInFlight.add(pipelineId);
  let tempVerifyWt: ReturnType<typeof createTempWorktreeFromRef> | undefined;
  try {
    const db = getDb();
    const pipeline = db.prepare(
      'SELECT id, name, status, working_dir, integration_branch FROM pipelines WHERE id = ?',
    ).get(pipelineId) as {
      id: string;
      name: string;
      status: string;
      working_dir: string;
      integration_branch: string | null;
    } | undefined;
    if (!pipeline) {
      return {
        integrationBranch: null,
        finalGatesPassed: false,
        failedGateNames: ['pipeline_missing'],
        previewUrl: null,
        previewHealthy: null,
        summary: 'Pipeline not found',
      };
    }

    db.prepare(`
      UPDATE pipelines SET status = 'running', delivery_status = 'verifying'
      WHERE id = ? AND status IN ('completed', 'running', 'blocked')
    `).run(pipelineId);
    let integrationBranch = pipeline.integration_branch;
    let previewable = false;
    let failedGateNames: string[] = [];
    try {
      const dir = pipeline.working_dir;
      if (!dir || !existsSync(dir)) throw new Error('Working directory unavailable');
      if (integrationBranch || isGitRepo(dir)) {
        const merge = runStageMergeTrain(pipelineId);
        integrationBranch = merge.integrationBranch;
        if (merge.conflictTaskId) throw new Error('Unresolved merge conflict: ' + merge.conflictTaskId);
        const commit = execFileSync('git', ['rev-parse', '--verify', `refs/heads/${integrationBranch}`], {
          cwd: dir, stdio: 'pipe',
        }).toString().trim();
        tempVerifyWt = createTempWorktreeFromRef(dir, commit, `delivery-${pipelineId}`);
      }
      const verifyDir = tempVerifyWt?.path ?? dir;
      const gates = await runPipelineFinalGates(pipelineId, verifyDir);
      failedGateNames = gates.failedGates.map((g) => `${g.name} (${g.status})`);
      previewable = hasPreviewableScript(verifyDir);
    } catch (err) {
      failedGateNames = [err instanceof Error ? err.message : String(err)];
    }
    const finalGatesPassed = failedGateNames.length === 0;
    db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
      .run(pipelineId, logTimestamp(), finalGatesPassed ? 'success' : 'error',
        finalGatesPassed ? 'Final integration verification passed'
          : `Final integration verification failed: ${failedGateNames.join(', ')}`);

    // 3. Auto-boot Live Preview + runtime HTTP health probe (when final gates pass)
    let previewUrl: string | null = null;
    let previewHealthy: boolean | null = null;
    if (
      finalGatesPassed
      && !options?.skipPreview
      && previewable
    ) {
      try {
        // Preserve build output generated by required gates for the lifetime of this preview.
        const session = await startPreviewServer(pipelineId, undefined, tempVerifyWt);
        tempVerifyWt = undefined;
        previewUrl = session.url;
        const probe = await runHttpHealthGate(session.url, 8_000);
        previewHealthy = probe.status === 'passed';
        db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
          .run(
            pipelineId,
            logTimestamp(),
            previewHealthy ? 'success' : 'warning',
            previewHealthy
              ? `Auto-preview live and healthy at ${session.url}`
              : `Auto-preview started at ${session.url} but health probe reported: ${probe.stderr}`,
          );
      } catch (err) {
        previewHealthy = false;
        db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
          .run(
            pipelineId,
            logTimestamp(),
            'warning',
            `Auto-preview skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
      }
    }

    const summary = finalGatesPassed
      ? `Factory delivered cleanly${integrationBranch ? ` on ${integrationBranch}` : ''}${previewUrl ? ` · Preview: ${previewUrl}` : ''}.`
      : `Factory finished tasks, but final verification failed: ${failedGateNames.join(', ')}.`;

    // Do not overwrite a pause or a new wave started while verification was running.
    const settled = db.prepare(`
      UPDATE pipelines SET status = ?, delivery_status = ? WHERE id = ? AND status = 'running'
        AND delivery_status = 'verifying'
        AND NOT EXISTS (
          SELECT 1 FROM tasks WHERE pipeline_id = ? AND archived_at IS NULL
            AND status NOT IN ('completed', 'skipped')
        )
    `).run(finalGatesPassed ? 'completed' : 'blocked', finalGatesPassed ? null : 'failed', pipelineId, pipelineId);
    if (!settled.changes) {
      return { integrationBranch, finalGatesPassed: false, failedGateNames: ['delivery_superseded'],
        previewUrl, previewHealthy, summary: 'Pipeline changed during final delivery' };
    }

    // 4. Persist Delivery Summary to shared Blackboard
    try {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO blackboard_entries (id, pipeline_id, category, key, value, created_at, updated_at)
        VALUES (?, ?, 'delivery', 'final_delivery_summary', ?, ?, ?)
        ON CONFLICT(pipeline_id, category, key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
      `).run(`bb_del_${Date.now()}`, pipelineId, summary, now, now);
    } catch { /* ignore if table absent */ }

    eventBus.emit(finalGatesPassed ? 'pipeline:completed' : 'pipeline:failed', {
      pipelineId, pipelineName: pipeline.name, status: finalGatesPassed ? 'completed' : 'blocked',
    });
    eventBus.emit('factory:delivered', {
      pipelineId: pipeline.id,
      pipelineName: pipeline.name,
      status: finalGatesPassed ? 'completed' : 'failed',
      integrationBranch,
      finalGatesPassed,
      previewUrl,
      summary,
    });

    return {
      integrationBranch,
      finalGatesPassed,
      failedGateNames,
      previewUrl,
      previewHealthy,
      summary,
    };
  } finally {
    tempVerifyWt?.cleanup();
    finalDeliveryInFlight.delete(pipelineId);
  }
}

/** Listen for task completion events to advance pipelines, resume conflict merges, and run final delivery */
export function setupCascadeListener(): void {
  eventBus.on('task:completed', (data) => {
    const db = getDb();
    const pipeline = db.prepare(
      'SELECT id, name, status, autonomy_mode FROM pipelines WHERE id = ?',
    ).get(data.pipelineId) as { id: string; name: string; status: string; autonomy_mode?: string } | undefined;

    if (!pipeline) return;

    const completedTask = db.prepare(
      'SELECT stage, name, source_task_id, output, duration, tokens FROM tasks WHERE id = ?',
    ).get(data.taskId) as {
      stage: number;
      name: string;
      source_task_id: string | null;
      output: string | null;
      duration: string | null;
      tokens: number | null;
    } | undefined;

    // 0. Supervisor Fix completion: unblock the failed source task & cascade its downstream dependents
    if (completedTask && completedTask.name.startsWith('Supervisor Fix:') && completedTask.source_task_id) {
      try {
        const sourceTask = db.prepare(
          'SELECT id, name, status FROM tasks WHERE id = ?',
        ).get(completedTask.source_task_id) as { id: string; name: string; status: string } | undefined;

        if (sourceTask && (sourceTask.status === 'failed' || sourceTask.status === 'blocked')) {
          const recoveredOutput = completedTask.output
            ? `[Recovered via ${completedTask.name}]\n${completedTask.output}`
            : `Recovered via ${completedTask.name}`;
          const cascade = completeAndCascade(
            sourceTask.id,
            recoveredOutput,
            completedTask.duration ?? '0s',
            completedTask.tokens ?? 0,
            { awaitFinalDelivery: true },
          );
          db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
            .run(
              pipeline.id,
              logTimestamp(),
              'success',
              `[Supervisor] '${completedTask.name}' resolved failure on '${sourceTask.name}' — unblocked ${cascade.cascaded.length} downstream task(s)`,
            );
          for (const cascadedId of cascade.cascaded) {
            const cascadedTask = db.prepare('SELECT id, pipeline_id, name, status FROM tasks WHERE id = ?')
              .get(cascadedId) as { id: string; pipeline_id: string; name: string; status: string } | undefined;
            if (cascadedTask?.status === 'queued') {
              workerPool.enqueue({
                taskId: cascadedId,
                pipelineId: cascadedTask.pipeline_id,
                taskName: cascadedTask.name,
                execute: () => runTask(cascadedId),
              });
            } else if (cascadedTask?.status === 'awaiting_approval') {
              eventBus.emit('task:approval_needed', {
                taskId: cascadedId,
                pipelineId: cascadedTask.pipeline_id,
                taskName: cascadedTask.name,
                status: 'awaiting_approval',
              });
            }
          }
        }
      } catch (err) {
        console.warn(`[Supervisor] Failed to cascade recovery for ${completedTask.source_task_id}:`, (err as Error).message);
      }
    }

    // 1. Auto-resume Merge Train when a Git Conflict (merge) Fixer finishes & promoted its merge
    if (
      completedTask
      && (completedTask.name.startsWith('Git Conflict (merge):') || completedTask.name.startsWith('Merge Conflict:'))
    ) {
      try {
        const sourceRow = completedTask.source_task_id
          ? db.prepare('SELECT worktree_status FROM tasks WHERE id = ?')
            .get(completedTask.source_task_id) as { worktree_status: string | null } | undefined
          : undefined;
        // finalizeMergeFixerTask already promoted the merge commit and set worktree_status='merged' on success.
        // Only resume the train if the conflict actually resolved; never blindly overwrite blocked_by_conflict.
        if (!sourceRow || sourceRow.worktree_status === 'merged') {
          db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
            .run(pipeline.id, logTimestamp(), 'info', `Conflict fixer '${completedTask.name}' resolved — resuming Auto-Merge Train`);
          runStageMergeTrain(pipeline.id, completedTask.stage);
        }
      } catch (err) {
        console.warn(`[MergeTrain] Conflict-resume merge skipped for ${pipeline.id}:`, (err as Error).message);
      }
    }

    // 1b. Closed-loop PR Review / CI Failure Fixer: auto-merge & push back to PR branch
    if (
      completedTask
      && (completedTask.name.startsWith('PR Review Fix (#') || completedTask.name.startsWith('CI Failure Fix (#'))
    ) {
      try {
        finalizePrFeedbackFixerTask(data.taskId);
      } catch (err) {
        console.warn(`[PRLoop] Auto-finalize skipped for ${data.taskId}:`, (err as Error).message);
      }
      // PR feedback fixers are out-of-band maintenance tasks — do not re-trigger
      // stage merge-train, wave replan, or final factory delivery.
      return;
    }

    // 2. In autopilot mode, run Stage Auto-Merge Train whenever an entire stage finishes
    if (pipeline.autonomy_mode === 'autopilot' && completedTask) {
      try {
        const remaining = db.prepare(
          "SELECT COUNT(*) as cnt FROM tasks WHERE pipeline_id = ? AND stage = ? AND archived_at IS NULL AND status NOT IN ('completed', 'skipped')",
        ).get(data.pipelineId, completedTask.stage) as { cnt: number };

        if (remaining.cnt === 0) {
          eventBus.emit('pipeline:stage_advanced', {
            pipelineId: pipeline.id,
            pipelineName: pipeline.name,
            status: pipeline.status,
            stage: completedTask.stage,
          });
          runStageMergeTrain(pipeline.id, completedTask.stage);
          // AgentFlow 3.0: Dynamically refine remaining downstream wave tasks based on completed wave artifacts
          void runWaveDynamicReplan({
            pipelineId: pipeline.id,
            completedStage: completedTask.stage,
          }).catch((err) => {
            console.warn(`[RePlanner] Wave replan skipped for ${pipeline.id}:`, (err as Error).message);
          });
        }
      } catch (err) {
        console.warn(`[MergeTrain] Stage auto-merge skipped for ${pipeline.id}:`, (err as Error).message);
      }
    }

    // 3. Re-read fresh pipeline status (Supervisor cascades or conflict fixers may have changed it)
    const freshPipeline = db.prepare(
      'SELECT id, name, status, autonomy_mode, delivery_status FROM pipelines WHERE id = ?',
    ).get(data.pipelineId) as { id: string; name: string; status: string; autonomy_mode: string; delivery_status: string | null } | undefined;

    if (freshPipeline?.status === 'running' && freshPipeline.delivery_status === 'pending') {
      scheduleFinalDelivery(freshPipeline.id);
    } else if (freshPipeline?.status === 'completed' && freshPipeline.autonomy_mode !== 'autopilot') {
      eventBus.emit('pipeline:completed', {
        pipelineId: freshPipeline.id, pipelineName: freshPipeline.name, status: 'completed',
      });
    }
  });
}
