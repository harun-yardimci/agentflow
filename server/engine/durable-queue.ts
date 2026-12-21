import os from 'node:os';
import { getDockerSandboxStatus } from '../executor/docker-sandbox.js';
import { removeInterruptedAgent } from '../executor/agent-container.js';
import { getDb } from '../db/connection.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { eventBus } from './event-bus.js';
import { recalcPipelineStatus } from '../services/pipeline-service.js';

export type DurableJobStatus = 'pending' | 'leased' | 'completed' | 'failed' | 'cancelled';

export interface DurableQueueJob {
  id: string;
  taskId: string;
  pipelineId: string;
  taskName: string;
  status: DurableJobStatus;
  priority: number;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leasedAt: string | null;
  heartbeatAt: string | null;
  availableAt: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DurableQueueStatus {
  leaseOwner: string;
  autoResumeEnabled: boolean;
  counts: Record<DurableJobStatus, number>;
  activeLeases: DurableQueueJob[];
  pendingJobs: DurableQueueJob[];
  staleLeaseCount: number;
}

export interface QueueRecoveryReport {
  recoveredTasks: number;
  expiredLeases: number;
  requeuedPipelines: string[];
  resumedTaskIds: string[];
}

interface DurableQueueRow {
  id: string;
  task_id: string;
  pipeline_id: string;
  task_name: string;
  status: string;
  priority: number;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  leased_at: string | null;
  heartbeat_at: string | null;
  available_at: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

const LEASE_OWNER = `${os.hostname()}:${process.pid}`;
const DEFAULT_STALE_LEASE_MS = 90_000;
const HEARTBEAT_INTERVAL_MS = 15_000;

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

function toDurableJob(row: DurableQueueRow): DurableQueueJob {
  return {
    id: row.id,
    taskId: row.task_id,
    pipelineId: row.pipeline_id,
    taskName: row.task_name,
    status: (row.status as DurableJobStatus) || 'pending',
    priority: row.priority ?? 0,
    attempts: row.attempts ?? 0,
    maxAttempts: row.max_attempts ?? 3,
    leaseOwner: row.lease_owner ?? null,
    leasedAt: row.leased_at ?? null,
    heartbeatAt: row.heartbeat_at ?? null,
    availableAt: row.available_at,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getDurableLeaseOwner(): string {
  return LEASE_OWNER;
}

export function isDurableAutoResumeEnabled(): boolean {
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT value FROM settings WHERE key = 'durable_auto_resume'")
      .get() as { value: string } | undefined;
    return row ? row.value !== 'false' : true;
  } catch {
    return true;
  }
}

function priorityScore(raw: string | null | undefined): number {
  switch (raw) {
    case 'urgent':
      return 30;
    case 'high':
      return 20;
    case 'medium':
      return 10;
    default:
      return 0;
  }
}

/**
 * Persist a durable job entry for a task if no pending/leased job already exists.
 * Safe and idempotent across retries and restarts.
 */
export function recordDurableEnqueue(input: {
  taskId: string;
  pipelineId: string;
  taskName: string;
  priority?: number;
  maxAttempts?: number;
}): DurableQueueJob | null {
  try {
    const db = getDb();
    const existing = db
      .prepare(
        "SELECT * FROM durable_queue WHERE task_id = ? AND status IN ('pending', 'leased') ORDER BY created_at DESC LIMIT 1",
      )
      .get(input.taskId) as DurableQueueRow | undefined;
    if (existing) {
      return toDurableJob(existing);
    }

    let resolvedPriority = input.priority ?? 0;
    if (input.priority === undefined) {
      const taskRow = db
        .prepare('SELECT priority FROM tasks WHERE id = ?')
        .get(input.taskId) as { priority: string | null } | undefined;
      resolvedPriority = priorityScore(taskRow?.priority);
    }

    const now = new Date().toISOString();
    const id = `dq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    db.prepare(`
      INSERT INTO durable_queue (
        id, task_id, pipeline_id, task_name, status, priority,
        attempts, max_attempts, available_at, created_at, updated_at
      ) SELECT ?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM durable_queue WHERE task_id = ? AND status IN ('pending', 'leased')
        )
    `).run(
      id,
      input.taskId,
      input.pipelineId,
      input.taskName,
      resolvedPriority,
      input.maxAttempts ?? 3,
      now,
      now,
      now,
      input.taskId,
    );

    const row = db.prepare('SELECT * FROM durable_queue WHERE id = ?').get(id) as DurableQueueRow | undefined;
    return row ? toDurableJob(row) : null;
  } catch {
    // Non-fatal in minimal unit test DBs without durable_queue rows/FKs
    return null;
  }
}

/** Acquire or refresh a lease for a task when WorkerPool begins executing it */
export function claimDurableLease(taskId: string, pipelineId?: string, taskName?: string): boolean {
  try {
    const db = getDb();
    const now = new Date().toISOString();
    return db.transaction(() => {
      // Recheck the task under the same write lock as the claim. A peer may
      // have finished it between the pool's stale check and this transaction.
      if (!db.prepare("SELECT 1 FROM tasks WHERE id = ? AND status IN ('queued','running') AND archived_at IS NULL").get(taskId)) {
        return false;
      }
      const existing = db
        .prepare(
          "SELECT id, status, lease_owner FROM durable_queue WHERE task_id = ? AND status IN ('pending', 'leased') ORDER BY created_at DESC LIMIT 1",
        )
        .get(taskId) as { id: string; status: string; lease_owner: string | null } | undefined;

      if (existing) {
        // CAS guard: only claim pending rows or leases already owned by this process
        const res = db.prepare(`
          UPDATE durable_queue
          SET status = 'leased',
              lease_owner = ?,
              leased_at = COALESCE(leased_at, ?),
              heartbeat_at = ?,
              attempts = CASE WHEN status = 'pending' THEN attempts + 1 ELSE attempts END,
              updated_at = ?
          WHERE id = ? AND docker_wait_run_id IS NULL AND (status = 'pending' OR lease_owner = ?)
        `).run(LEASE_OWNER, now, now, now, existing.id, LEASE_OWNER);
        return res.changes > 0;
      }

      if (pipelineId && taskName) {
        const created = recordDurableEnqueue({ taskId, pipelineId, taskName });
        if (created) {
          const res = db.prepare(`
            UPDATE durable_queue
            SET status = 'leased',
                lease_owner = ?,
                leased_at = ?,
                heartbeat_at = ?,
                attempts = 1,
                updated_at = ?
            WHERE id = ? AND status = 'pending' AND docker_wait_run_id IS NULL
          `).run(LEASE_OWNER, now, now, now, created.id);
          return res.changes > 0;
        }
      }
      return false;
    }).immediate();
  } catch {
    // Non-fatal
    return false;
  }
}

/** Update lease heartbeats for all tasks currently running in this process */
export function refreshDurableHeartbeats(activeTaskIds: string[]): number {
  if (activeTaskIds.length === 0) return 0;
  try {
    const db = getDb();
    const now = new Date().toISOString();
    const placeholders = activeTaskIds.map(() => '?').join(',');
    const res = db
      .prepare(
        `UPDATE durable_queue
         SET heartbeat_at = ?, updated_at = ?
         WHERE status = 'leased' AND lease_owner = ? AND task_id IN (${placeholders})`,
      )
      .run(now, now, LEASE_OWNER, ...activeTaskIds);
    return res.changes;
  } catch {
    return 0;
  }
}

/** Release the worker slot, but keep the same durable job until the daemon can be verified. */
export function deferDockerJob(taskId: string, runId: string): boolean {
  return parkDockerLease(taskId, runId, LEASE_OWNER);
}

/** The caller holds the write lock and has verified the owner and current run. */
function parkDockerLease(taskId: string, runId: string, owner: string | null): boolean {
  const db = getDb();
  const now = new Date().toISOString();
  const result = db.prepare(`
    UPDATE durable_queue
    SET status = 'pending', lease_owner = NULL, leased_at = NULL, heartbeat_at = NULL,
        docker_wait_run_id = ?, last_error = 'Waiting for Docker', updated_at = ?
    WHERE task_id = ? AND status = 'leased' AND lease_owner IS ?
      AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = 'running' AND current_run_id = ?)
  `).run(runId, now, taskId, owner, taskId, runId);
  if (!result.changes) return false;
  db.prepare(`
    UPDATE tasks SET status = 'queued', iteration = MAX(0, iteration - 1), current_run_id = NULL
    WHERE id = ?
  `).run(taskId);
  return true;
}

interface DockerWait {
  id: string;
  pipeline_id: string;
  task_id: string;
  run_id: string;
  container: string | null;
}

async function checkDockerWaits(active: Set<string>): Promise<DockerWait[]> {
  const db = getDb();
  const waiting = db.prepare(`
    SELECT q.id, q.pipeline_id, q.task_id, r.id AS run_id, json_extract(r.metadata_json, '$.agentContainer') AS container
    FROM durable_queue q
    JOIN execution_runs r ON r.id = q.docker_wait_run_id AND r.task_id = q.task_id AND r.status = 'interrupted'
    JOIN tasks t ON t.id = q.task_id
    JOIN pipelines p ON p.id = q.pipeline_id
    WHERE q.status = 'pending' AND t.status = 'queued' AND t.archived_at IS NULL AND p.status != 'paused'
  `).all() as DockerWait[];
  if (!waiting.length) return [];
  const status = await getDockerSandboxStatus(true);
  if (!status.agentSandboxEnabled || !status.available || !status.agentImageReady) return [];

  // A disconnected client does not prove that its agent stopped (e.g. Docker live restore).
  const pending = db.prepare("SELECT 1 FROM durable_queue WHERE id = ? AND status = 'pending' AND docker_wait_run_id = ?");
  const ready: DockerWait[] = [];
  await Promise.all(waiting.map(async job => {
    if (active.has(job.task_id)) return;
    try {
      if (job.container) {
        await removeInterruptedAgent(job.run_id, JSON.parse(job.container), () =>
          !!pending.get(job.id, job.run_id));
      }
      ready.push(job);
    } catch (err) {
      console.warn(`[DurableQueue] Still waiting for Docker on ${job.run_id}:`, (err as Error).message);
    }
  }));
  return ready;
}

/** Mark a durable job completed, failed, or cancelled */
export function finishDurableJob(
  taskId: string,
  status: 'completed' | 'failed' | 'cancelled',
  errorMessage?: string,
): void {
  try {
    const db = getDb();
    const now = new Date().toISOString();
    // runTask handles many failures internally. A resolved Promise is not a successful task.
    // Only cancellation can close a job while it waits for Docker.
    db.prepare(`
      UPDATE durable_queue
      SET status = CASE WHEN ? = 'completed' AND EXISTS (
            SELECT 1 FROM tasks t LEFT JOIN execution_runs r ON r.id = t.current_run_id
            WHERE t.id = durable_queue.task_id AND (
              t.status IN ('failed','blocked','rejected','auth_required')
              OR (t.status = 'queued' AND r.status IN ('failed','timeout'))
            )
          ) THEN 'failed' ELSE ? END,
          last_error = COALESCE(?, last_error), updated_at = ?
      WHERE task_id = ? AND
        ((status = 'pending' AND (docker_wait_run_id IS NULL OR ? = 'cancelled'))
         OR (status = 'leased' AND lease_owner = ?))
    `).run(status, status, errorMessage?.slice(0, 1000) ?? null, now, taskId, status, LEASE_OWNER);
  } catch {
    // Non-fatal
  }
}

/** Cancel all pending/leased durable jobs for a pipeline */
export function cancelDurableJobsForPipeline(pipelineId: string): number {
  try {
    const db = getDb();
    const now = new Date().toISOString();
    const res = db
      .prepare(`
        UPDATE durable_queue
        SET status = 'cancelled', updated_at = ?
        WHERE pipeline_id = ? AND (status = 'pending' OR (status = 'leased' AND lease_owner = ?))
      `)
      .run(now, pipelineId, LEASE_OWNER);
    return res.changes;
  } catch {
    return 0;
  }
}

/** Inspect queue counts, active leases, and stale/expired leases */
export function getDurableQueueStatus(staleThresholdMs = DEFAULT_STALE_LEASE_MS): DurableQueueStatus {
  const counts: Record<DurableJobStatus, number> = {
    pending: 0,
    leased: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };

  try {
    const db = getDb();
    const grouped = db
      .prepare('SELECT status, COUNT(*) AS cnt FROM durable_queue GROUP BY status')
      .all() as Array<{ status: string; cnt: number }>;

    for (const row of grouped) {
      if (row.status in counts) {
        counts[row.status as DurableJobStatus] = row.cnt;
      }
    }

    const activeLeases = (
      db
        .prepare("SELECT * FROM durable_queue WHERE status = 'leased' ORDER BY leased_at ASC LIMIT 25")
        .all() as DurableQueueRow[]
    ).map(toDurableJob);

    const pendingJobs = (
      db
        .prepare("SELECT * FROM durable_queue WHERE status = 'pending' ORDER BY priority DESC, created_at ASC LIMIT 25")
        .all() as DurableQueueRow[]
    ).map(toDurableJob);

    const cutoffIso = new Date(Date.now() - staleThresholdMs).toISOString();
    const staleRow = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM durable_queue WHERE status = 'leased' AND COALESCE(heartbeat_at, leased_at, updated_at) < ?",
      )
      .get(cutoffIso) as { cnt: number };

    return {
      leaseOwner: LEASE_OWNER,
      autoResumeEnabled: isDurableAutoResumeEnabled(),
      counts,
      activeLeases,
      pendingJobs,
      staleLeaseCount: staleRow?.cnt ?? 0,
    };
  } catch {
    return {
      leaseOwner: LEASE_OWNER,
      autoResumeEnabled: true,
      counts,
      activeLeases: [],
      pendingJobs: [],
      staleLeaseCount: 0,
    };
  }
}

/**
 * Crash / Restart Recovery (Temporal-lite):
 *  1. Detects expired durable leases (from a dead worker PID or stale heartbeat) and resets them to `pending`.
 *  2. Detects orphaned `tasks.status = 'running'` rows not owned by the live process, marks their unfinished
 *     `execution_runs` as `interrupted`, and safely transitions the task back to `queued` while preserving
 *     its `worktree_path` & `session_id` so execution resumes cleanly without losing work.
 *  3. Optionally invokes the provided `resumePipeline` callback for affected pipelines when `autoResume` is enabled.
 */
export async function recoverDurableQueue(options?: {
  staleThresholdMs?: number;
  activeTaskIds?: Set<string>;
  autoResume?: boolean;
  startupMode?: boolean;
  /** A Docker health poll must not dispatch pending jobs from unrelated pipelines. */
  dockerOnly?: boolean;
  resumePipeline?: (pipelineId: string) => { started: string[] };
}): Promise<QueueRecoveryReport> {
  const db = getDb();
  const staleMs = options?.staleThresholdMs ?? DEFAULT_STALE_LEASE_MS;
  const activeSet = options?.activeTaskIds ?? new Set<string>();
  const startupMode = options?.startupMode === true;
  const cutoffIso = new Date(Date.now() - staleMs).toISOString();
  const now = new Date().toISOString();

  let expiredLeases = 0;
  let recoveredTasks = 0;
  const affectedPipelines = new Set<string>();
  const recalcOnlyPipelines = new Set<string>();
  const exhaustedTaskIds = new Set<string>();
  const resumedTaskIds: string[] = [];

  const readyDockerJobs = await checkDockerWaits(activeSet);
  if (options?.dockerOnly && !readyDockerJobs.length) {
    return { recoveredTasks, expiredLeases, requeuedPipelines: [], resumedTaskIds };
  }
  const freshLeaseCheck = db.prepare(`
    SELECT lease_owner FROM durable_queue
    WHERE task_id = ? AND status = 'leased'
      AND COALESCE(heartbeat_at, leased_at, updated_at) >= ?
    LIMIT 1
  `);
  function canReclaim(taskId: string): boolean {
    if (activeSet.has(taskId)) return false;
    const lease = freshLeaseCheck.get(taskId, cutoffIso) as { lease_owner: string | null } | undefined;
    if (!lease) return true;
    if (!startupMode) return false;
    if (!lease.lease_owner) return true;
    const [host, pid] = lease.lease_owner.split(':');
    if (host !== os.hostname() || !pid || !/^[1-9]\d*$/.test(pid)) return false;
    try {
      process.kill(Number(pid), 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }

  // The Docker daemon survives SIGKILL. Fence old writers before releasing any leases,
  // without holding SQLite's write lock while the daemon responds.
  const tracked = db.prepare(`
    SELECT id, task_id, json_extract(metadata_json, '$.agentContainer') AS container
    FROM execution_runs WHERE status = 'running' AND container IS NOT NULL
  `);
  const trackedRuns = () => tracked.all() as Array<{ id: string; task_id: string; container: string }>;
  const cleared = new Set<string>();
  const unverified = new Set<string>();
  const stillRunning = db.prepare("SELECT 1 FROM execution_runs WHERE id = ? AND status = 'running'");
  const orphanCandidates = options?.dockerOnly ? [] : trackedRuns();
  await Promise.all(orphanCandidates.map(async (run) => {
    if (!canReclaim(run.task_id)) return;
    try {
      await removeInterruptedAgent(run.id, JSON.parse(run.container), () =>
        !!stillRunning.get(run.id) && canReclaim(run.task_id));
      cleared.add(run.id);
    } catch (err) {
      unverified.add(run.id);
      console.warn(`[DurableQueue] Deferring recovery of ${run.id}:`, (err as Error).message);
    }
  }));
  // A failed ownership check on a healthy engine must never release a lease.
  const docker = unverified.size ? await getDockerSandboxStatus(true) : null;
  const dockerOffline = docker?.agentSandboxEnabled && !docker.available;

  db.transaction(() => {
    const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');

    // Re-read under the lock to include any runs registered during Docker cleanup.
    const blockedRuns = trackedRuns().filter(r => !cleared.has(r.id));
    const blockedTasks = new Set(blockedRuns.map(r => r.task_id));

    const releaseDockerJob = db.prepare(`
      UPDATE durable_queue SET docker_wait_run_id = NULL, last_error = NULL, available_at = ?, updated_at = ?
      WHERE id = ? AND status = 'pending' AND docker_wait_run_id = ?
        AND EXISTS (SELECT 1 FROM tasks WHERE id = durable_queue.task_id AND status = 'queued' AND archived_at IS NULL)
        AND EXISTS (SELECT 1 FROM pipelines WHERE id = durable_queue.pipeline_id AND status != 'paused')
    `);
    for (const job of readyDockerJobs) {
      if (blockedTasks.has(job.task_id)) continue;
      if (releaseDockerJob.run(now, now, job.id, job.run_id).changes) {
        recoveredTasks++;
        affectedPipelines.add(job.pipeline_id);
      }
    }
    if (options?.dockerOnly) return;

    // 0. Reconcile zombie pending/leased durable_queue rows whose task already terminated or was deleted
    const openQueueRows = db
      .prepare(`
        SELECT dq.id, dq.task_id, t.status AS task_status
        FROM durable_queue dq
        LEFT JOIN tasks t ON t.id = dq.task_id
        WHERE dq.status IN ('pending', 'leased')
      `)
      .all() as Array<{ id: string; task_id: string; task_status: string | null }>;

    for (const row of openQueueRows) {
      if (activeSet.has(row.task_id) || blockedTasks.has(row.task_id)) continue;
      if (row.task_status && ['queued', 'running', 'pending_requeue'].includes(row.task_status)) {
        continue;
      }
      let nextStatus: DurableJobStatus = 'cancelled';
      if (row.task_status === 'completed' || row.task_status === 'skipped') {
        nextStatus = 'completed';
      } else if (row.task_status && ['failed', 'blocked', 'rejected', 'auth_required'].includes(row.task_status)) {
        nextStatus = 'failed';
      }
      db.prepare('UPDATE durable_queue SET status = ?, updated_at = ? WHERE id = ?')
        .run(nextStatus, now, row.id);
    }

    // 1. Reclaim expired durable leases
    // A different process may still be serving the same database during startup.
    // Only reclaim a fresh local lease when the OS confirms that the owner exited.
    const staleLeases = (startupMode
      ? db.prepare(`
          SELECT id, task_id, pipeline_id, task_name, attempts, max_attempts, lease_owner
          FROM durable_queue
          WHERE status = 'leased'
            AND (lease_owner IS NULL OR lease_owner LIKE ? OR COALESCE(heartbeat_at, leased_at, updated_at) < ?)
        `).all(`${os.hostname()}:%`, cutoffIso)
      : db.prepare(`
          SELECT id, task_id, pipeline_id, task_name, attempts, max_attempts, lease_owner
          FROM durable_queue
          WHERE status = 'leased'
            AND COALESCE(heartbeat_at, leased_at, updated_at) < ?
        `).all(cutoffIso)
    ) as Array<{
      id: string;
      task_id: string;
      pipeline_id: string;
      task_name: string;
      attempts: number;
      max_attempts: number;
      lease_owner: string | null;
    }>;

    for (const lease of staleLeases) {
      if (!canReclaim(lease.task_id)) continue;
      if (blockedTasks.has(lease.task_id)) {
        // The owner died before it could persist the Docker wait. Keep the exact
        // run as a fence until the heartbeat can verify the original engine.
        if (!dockerOffline || lease.attempts >= lease.max_attempts) continue;
        const runs = blockedRuns.filter(r => r.task_id === lease.task_id);
        if (runs.length !== 1 || !unverified.has(runs[0].id)) continue;
        const runId = runs[0].id;
        if (!parkDockerLease(lease.task_id, runId, lease.lease_owner)) continue;
        db.prepare(`
          UPDATE execution_runs SET status = 'interrupted', completed_at = ?,
            error_message = COALESCE(error_message, 'Process restarted while Docker was unavailable')
          WHERE id = ? AND status = 'running'
        `).run(now, runId);
        db.prepare(`
          UPDATE task_cycles SET status = 'queued'
          WHERE id = (SELECT cycle_id FROM execution_runs WHERE id = ?) AND status = 'running'
        `).run(runId);
        recalcOnlyPipelines.add(lease.pipeline_id);
        insertLog.run(lease.pipeline_id, logTimestamp(), 'warning',
          `[DurableQueue] '${lease.task_name}' interrupted on restart — waiting for Docker`);
        continue;
      }
      expiredLeases++;
      if (lease.attempts >= lease.max_attempts) {
        exhaustedTaskIds.add(lease.task_id);
        recalcOnlyPipelines.add(lease.pipeline_id);
        const exhaustionMsg = `Exceeded durable recovery attempts (${lease.attempts}/${lease.max_attempts}) after crash/restart`;
        db.prepare(`
          UPDATE durable_queue
          SET status = 'failed', last_error = ?, updated_at = ?
          WHERE id = ?
        `).run(exhaustionMsg, now, lease.id);
        db.prepare(`
          UPDATE execution_runs
          SET status = 'failed',
              completed_at = COALESCE(completed_at, ?),
              error_message = COALESCE(error_message, ?)
          WHERE task_id = ? AND status = 'running'
        `).run(now, exhaustionMsg, lease.task_id);
        db.prepare(`
          UPDATE tasks
          SET status = 'failed', current_run_id = NULL
          WHERE id = ? AND status IN ('running', 'queued')
        `).run(lease.task_id);
        insertLog.run(
          lease.pipeline_id,
          logTimestamp(),
          'error',
          `[DurableQueue] Task '${lease.task_name}' marked failed — ${exhaustionMsg}`,
        );
      } else {
        db.prepare(`
          UPDATE durable_queue
          SET status = 'pending', lease_owner = NULL, leased_at = NULL, heartbeat_at = NULL,
              available_at = ?, updated_at = ?
          WHERE id = ?
        `).run(now, now, lease.id);
        affectedPipelines.add(lease.pipeline_id);
      }
    }

    // 2. Reclaim any orphaned `running` tasks left behind by an unclean process exit
    const orphanTasks = db
      .prepare("SELECT id, pipeline_id, name, current_run_id FROM tasks WHERE status = 'running'")
      .all() as Array<{
        id: string;
        pipeline_id: string;
        name: string;
        current_run_id: string | null;
      }>;

    for (const task of orphanTasks) {
      if (blockedTasks.has(task.id) || activeSet.has(task.id) || exhaustedTaskIds.has(task.id)) continue;
      if (freshLeaseCheck.get(task.id, cutoffIso)) continue;

      recoveredTasks++;
      affectedPipelines.add(task.pipeline_id);

      // Refund exactly the current, interrupted attempt. A completed run awaiting
      // verification must keep its iteration even if the server exited.
      const interrupted = task.current_run_id && stillRunning.get(task.current_run_id);
      db.prepare(`
        UPDATE execution_runs
        SET status = 'interrupted',
            completed_at = COALESCE(completed_at, ?),
            error_message = COALESCE(error_message, 'Process restarted while task was executing — scheduled for durable resume')
        WHERE task_id = ? AND status = 'running'
      `).run(now, task.id);

      // Keep worktree_path intact so the agent resumes on the same branch/worktree!
      db.prepare(
        "UPDATE tasks SET status = 'queued', iteration = MAX(0, iteration - ?), current_run_id = NULL WHERE id = ? AND status = 'running'",
      ).run(interrupted ? 1 : 0, task.id);

      insertLog.run(
        task.pipeline_id,
        logTimestamp(),
        'warning',
        `[DurableQueue] Recovered interrupted task '${task.name}' after restart — re-queued with existing worktree/session`,
      );
    }

    // Also include pipelines that still have pending durable_queue jobs
    const pendingPipelines = db
      .prepare("SELECT DISTINCT pipeline_id FROM durable_queue WHERE status = 'pending' AND docker_wait_run_id IS NULL")
      .all() as Array<{ pipeline_id: string }>;
    for (const p of pendingPipelines) {
      affectedPipelines.add(p.pipeline_id);
    }

    const pipelinesToRecalc = new Set<string>([...affectedPipelines, ...recalcOnlyPipelines]);
    for (const pid of pipelinesToRecalc) {
      try {
        recalcPipelineStatus(pid);
      } catch { /* ignore deleted pipeline */ }
    }
  }).immediate();

  const shouldAutoResume = options?.autoResume ?? isDurableAutoResumeEnabled();
  const requeuedPipelines: string[] = [];

  if (shouldAutoResume && options?.resumePipeline) {
    for (const pid of affectedPipelines) {
      try {
        const res = options.resumePipeline(pid);
        if (res.started.length > 0) {
          requeuedPipelines.push(pid);
          resumedTaskIds.push(...res.started);
        }
      } catch (err) {
        console.warn(`[DurableQueue] Auto-resume skipped for ${pid}:`, (err as Error).message);
      }
    }
  }

  if (recoveredTasks > 0 || expiredLeases > 0 || resumedTaskIds.length > 0) {
    eventBus.emit('queue:recovered', {
      recoveredTasks,
      expiredLeases,
      requeuedPipelines,
    });
  }

  return {
    recoveredTasks,
    expiredLeases,
    requeuedPipelines,
    resumedTaskIds,
  };
}

/**
 * Poll Docker waits on each heartbeat and reclaim stale external leases every fourth tick.
 */
export function startDurableQueueHeartbeat(
  getActiveTaskIds: () => string[],
  resumePipeline?: (pipelineId: string) => { started: string[] },
): void {
  stopDurableQueueHeartbeat();
  let tick = 0;
  let recovering = false;
  heartbeatTimer = setInterval(async () => {
    const activeIds = getActiveTaskIds();
    refreshDurableHeartbeats(activeIds);
    tick += 1;
    if (recovering) return;
    recovering = true;
    try {
      const waiting = getDb().prepare(
        "SELECT 1 FROM durable_queue WHERE status = 'pending' AND docker_wait_run_id IS NOT NULL LIMIT 1",
      ).get();
      const stale = tick % 4 === 0 && getDurableQueueStatus().staleLeaseCount > 0;
      if (waiting || stale) {
        await recoverDurableQueue({ activeTaskIds: new Set(activeIds), resumePipeline, dockerOnly: !stale });
      }
    } catch { /* non-fatal watchdog tick */ }
    finally { recovering = false; }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
}

export function stopDurableQueueHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}
