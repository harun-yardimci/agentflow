import { getDb } from '../db/connection.js';
import { recalcPipelineStatus } from '../services/pipeline-service.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import {
  cancelDurableJobsForPipeline,
  claimDurableLease,
  finishDurableJob,
  recordDurableEnqueue,
} from './durable-queue.js';

export interface TaskJob {
  taskId: string;
  pipelineId: string;
  taskName: string;
  execute: () => Promise<void>;
}

interface RunningJob {
  taskId: string;
  pipelineId: string;
  abortFn: (() => void) | null;
  controller: AbortController;
  aborted: boolean;
  steering: boolean;
  startedAt: number;
}

export interface PoolStatus {
  maxConcurrent: number;
  running: number;
  queued: number;
  jobs: { taskId: string; pipelineId: string; runningForMs: number }[];
}

class WorkerPool {
  private running = new Map<string, RunningJob>();
  private queue: TaskJob[] = [];
  private pendingRequeue = new Map<string, TaskJob>();
  private maxConcurrent: number = 5;
  private shuttingDown: boolean = false;

  constructor() {
    this.loadMaxConcurrent();
  }

  /** Reload max_parallel_tasks from settings */
  loadMaxConcurrent(): void {
    try {
      const db = getDb();
      const row = db.prepare("SELECT value FROM settings WHERE key = 'max_parallel_tasks'").get() as { value: string } | undefined;
      this.maxConcurrent = row ? Math.max(1, parseInt(row.value, 10) || 5) : 5;
    } catch {
      this.maxConcurrent = 5;
    }
  }

  /** Enqueue a task for execution */
  enqueue(job: TaskJob): void {
    // Don't queue duplicates
    if (this.running.has(job.taskId) || this.queue.some((q) => q.taskId === job.taskId)) {
      return;
    }
    recordDurableEnqueue({
      taskId: job.taskId,
      pipelineId: job.pipelineId,
      taskName: job.taskName,
    });
    this.queue.push(job);
    this.processNext();
  }

  /**
   * Schedule a task to re-run immediately after its current in-flight execution finishes.
   * Used by self-healing and auto-retry inside runTask() while this.running still holds taskId.
   */
  requeue(job: TaskJob): void {
    if (this.running.has(job.taskId)) {
      this.pendingRequeue.set(job.taskId, job);
      return;
    }
    this.enqueue(job);
  }

  /** Try to start next queued job if capacity available */
  private processNext(): void {
    // Refresh capacity from settings on each cycle
    this.loadMaxConcurrent();

    if (this.running.size >= this.maxConcurrent || this.queue.length === 0) {
      return;
    }

    const job = this.queue.shift();
    if (!job) return;

    // Stale check: task may have been aborted/moved while waiting in queue
    try {
      const db = getDb();
      const row = db.prepare('SELECT status FROM tasks WHERE id = ? AND archived_at IS NULL').get(job.taskId) as { status: string } | undefined;
      if (!row || !['queued', 'running'].includes(row.status)) {
        finishDurableJob(job.taskId, 'cancelled');
        this.processNext();
        return;
      }
    } catch { /* proceed if DB check fails */ }

    if (!claimDurableLease(job.taskId, job.pipelineId, job.taskName)) {
      // A peer holds the lease, or the database could not guarantee exclusivity.
      this.processNext();
      return;
    }
    const runningJob: RunningJob = {
      controller: new AbortController(),
      taskId: job.taskId,
      pipelineId: job.pipelineId,
      abortFn: null,
      aborted: false,
      steering: false,
      startedAt: Date.now(),
    };

    this.running.set(job.taskId, runningJob);

    let failedErr: string | undefined;

    // Execute async — don't await, let it run in background
    job.execute()
      .catch((err) => {
        if (this.shuttingDown || runningJob.aborted || this.running.get(job.taskId) !== runningJob) return;
        failedErr = err instanceof Error ? err.message : String(err);
        console.error(`[WorkerPool] Task ${job.taskId} failed:`, failedErr);

        // Safety net: update DB so tasks don't stay stuck in "running"
        // WHERE status = 'running' guard prevents double-write if task-runner already handled it
        try {
          const db = getDb();
          const now = new Date().toISOString();
          const errorMsg = (failedErr ?? 'Unknown error').slice(0, 2000);

          db.prepare(
            "UPDATE execution_runs SET status = 'failed', completed_at = ?, error_message = ? WHERE task_id = ? AND status = 'running'"
          ).run(now, errorMsg, job.taskId);

          db.prepare(
            "UPDATE tasks SET status = 'failed', retry_count = retry_count + 1 WHERE id = ? AND status = 'running'"
          ).run(job.taskId);

          db.prepare(
            'INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)'
          ).run(job.pipelineId, logTimestamp(), 'error',
            `'${job.taskName}' failed in worker pool — ${errorMsg.slice(0, 200)}`);

          recalcPipelineStatus(job.pipelineId);
        } catch (dbErr) {
          console.error(`[WorkerPool] DB update failed for ${job.taskId}:`, (dbErr as Error).message);
        }
      })
      .finally(() => {
        // Identity guard: an aborted/unwinding run must NEVER clobber a retried job's running entry or lease
        const isCurrentRun = this.running.get(job.taskId) === runningJob;
        if (isCurrentRun) {
          this.running.delete(job.taskId);
        }

        // During graceful process shutdown, preserve durable queue leases so startup recovery resumes them
        if (this.shuttingDown) {
          return;
        }

        const deferred = isCurrentRun ? this.pendingRequeue.get(job.taskId) : undefined;
        if (deferred) {
          this.pendingRequeue.delete(job.taskId);
          finishDurableJob(job.taskId, 'completed');
          recordDurableEnqueue({
            taskId: deferred.taskId,
            pipelineId: deferred.pipelineId,
            taskName: deferred.taskName,
          });
          if (!this.queue.some((q) => q.taskId === deferred.taskId)) {
            this.queue.push(deferred);
          }
        } else if (isCurrentRun && !runningJob.aborted) {
          finishDurableJob(job.taskId, failedErr ? 'failed' : 'completed', failedErr);
        }
        // Process next in queue
        this.processNext();
      });
  }

  getRunSignal(taskId: string): AbortSignal | undefined {
    return this.running.get(taskId)?.controller.signal;
  }

  /** Register an abort function for a running task */
  registerAbort(taskId: string, abortFn: () => void): void {
    const job = this.running.get(taskId);
    if (!job) {
      // Task was already aborted before executor finished spawning — terminate immediately
      if (this.shuttingDown) {
        abortFn();
      }
      return;
    }
    job.abortFn = abortFn;
    if (job.aborted) {
      abortFn();
    }
  }

  /** Abort a specific task */
  abort(taskId: string): boolean {
    finishDurableJob(taskId, 'cancelled');
    const hadDeferred = this.pendingRequeue.delete(taskId);
    const job = this.running.get(taskId);
    if (job) {
      job.aborted = true;
      job.controller.abort();
      job.abortFn?.();
      this.running.delete(taskId);
      this.processNext();
      return true;
    }

    // Maybe it's still in queue
    const qIdx = this.queue.findIndex((q) => q.taskId === taskId);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
      return true;
    }

    return hadDeferred;
  }

  /** Abort all tasks in a pipeline */
  abortPipeline(pipelineId: string): number {
    cancelDurableJobsForPipeline(pipelineId);
    let aborted = 0;

    for (const [taskId, deferred] of this.pendingRequeue.entries()) {
      if (deferred.pipelineId === pipelineId) {
        this.pendingRequeue.delete(taskId);
        aborted++;
      }
    }

    // Abort running tasks
    for (const [taskId, job] of this.running.entries()) {
      if (job.pipelineId === pipelineId) {
        job.aborted = true;
        job.controller.abort();
        job.abortFn?.();
        this.running.delete(taskId);
        aborted++;
      }
    }

    // Remove queued tasks
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.pipelineId !== pipelineId);
    aborted += before - this.queue.length;

    if (aborted > 0) {
      this.processNext();
    }

    return aborted;
  }

  /** Check if a task is running or queued */
  isActive(taskId: string): boolean {
    return (
      this.running.has(taskId)
      || this.pendingRequeue.has(taskId)
      || this.queue.some((q) => q.taskId === taskId)
    );
  }

  /** Check if a task currently has an in-flight execution */
  isRunning(taskId: string): boolean {
    return this.running.has(taskId);
  }

  /**
   * Atomically interrupt an in-flight running task for mid-run steering and schedule its
   * steered continuation strictly AFTER the interrupted process exits and persists its session.
   * Prevents concurrent execution on the same git worktree and eliminates leaked steering flags.
   */
  interruptAndRequeueForSteering(taskId: string, nextJob?: TaskJob): boolean {
    const job = this.running.get(taskId);
    if (!job) {
      // Remove any stale queued copy if present
      const qIdx = this.queue.findIndex((q) => q.taskId === taskId);
      if (qIdx >= 0) this.queue.splice(qIdx, 1);
      if (nextJob) this.enqueue(nextJob);
      return false;
    }

    job.controller.abort();
    job.steering = true;
    job.aborted = true;
    if (nextJob) {
      this.pendingRequeue.set(taskId, nextJob);
    }
    // Keep job in `this.running` until its promise settles in `.finally()`, where `pendingRequeue`
    // launches `nextJob` strictly after Attempt #1 exits cleanly.
    job.abortFn?.();
    return true;
  }

  /** Consume and clear the per-run steering flag once handled by task-runner */
  consumeSteering(taskId: string): boolean {
    const job = this.running.get(taskId);
    if (!job?.steering) return false;
    job.steering = false;
    return true;
  }

  /** Whether the worker pool is currently in graceful process shutdown */
  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /** Abort all running tasks and clear queue — used during shutdown */
  abortAll(options?: { shutdown?: boolean }): number {
    if (options?.shutdown) {
      this.shuttingDown = true;
    }
    let aborted = this.pendingRequeue.size;
    this.pendingRequeue.clear();

    for (const [taskId, job] of this.running.entries()) {
      job.aborted = true;
      job.controller.abort();
      job.abortFn?.();
      this.running.delete(taskId);
      aborted++;
    }

    aborted += this.queue.length;
    this.queue = [];

    return aborted;
  }

  /** Return IDs of tasks actively executing in this process (for durable lease heartbeats) */
  getRunningTaskIds(): string[] {
    return Array.from(this.running.keys());
  }

  /** Get pool status */
  getStatus(): PoolStatus {
    const now = Date.now();
    return {
      maxConcurrent: this.maxConcurrent,
      running: this.running.size,
      queued: this.queue.length,
      jobs: Array.from(this.running.values()).map((j) => ({
        taskId: j.taskId,
        pipelineId: j.pipelineId,
        runningForMs: now - j.startedAt,
      })),
    };
  }
}

// Singleton
export const workerPool = new WorkerPool();
