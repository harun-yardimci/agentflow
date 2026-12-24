import { getDb } from '../db/connection.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { eventBus } from './event-bus.js';

export interface BudgetStatus {
  pipelineId: string;
  spentUsd: number;
  capUsd: number | null;
  percent: number | null;
  state: 'unlimited' | 'ok' | 'warning' | 'exceeded';
}

const WARNING_THRESHOLD = 0.8;

/** Compute current USD spend against a pipeline's configured budget cap. */
export function getPipelineBudgetStatus(pipelineId: string): BudgetStatus {
  const db = getDb();
  const pipeline = db.prepare(
    'SELECT id, name, status, budget_cap_usd FROM pipelines WHERE id = ?',
  ).get(pipelineId) as { id: string; name: string; status: string; budget_cap_usd: number | null } | undefined;

  if (!pipeline) {
    return { pipelineId, spentUsd: 0, capUsd: null, percent: null, state: 'unlimited' };
  }

  const spendRow = db.prepare(`
    SELECT COALESCE(SUM(COALESCE(er.cost_usd, 0)), 0) AS run_cost
    FROM execution_runs er
    JOIN tasks t ON t.id = er.task_id
    WHERE t.pipeline_id = ?
  `).get(pipelineId) as { run_cost: number } | undefined;

  const taskRow = db.prepare(
    'SELECT COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS task_cost FROM tasks WHERE pipeline_id = ?',
  ).get(pipelineId) as { task_cost: number } | undefined;

  // AI review gates run outside execution_runs and record their own cost.
  const gateRow = db.prepare(
    'SELECT COALESCE(SUM(cost_usd), 0) AS gate_cost FROM gate_runs WHERE pipeline_id = ?',
  ).get(pipelineId) as { gate_cost: number };

  const spentUsd = Math.max(spendRow?.run_cost ?? 0, taskRow?.task_cost ?? 0) + gateRow.gate_cost;
  const capUsd = pipeline.budget_cap_usd ?? null;

  if (capUsd === null || capUsd <= 0) {
    return { pipelineId, spentUsd, capUsd: null, percent: null, state: 'unlimited' };
  }

  const ratio = spentUsd / capUsd;
  const percent = Math.round(ratio * 100);
  const state: BudgetStatus['state'] =
    ratio >= 1 ? 'exceeded' : ratio >= WARNING_THRESHOLD ? 'warning' : 'ok';

  return { pipelineId, spentUsd, capUsd, percent, state };
}

/**
 * Evaluate budget after a run or before dispatching new work.
 * Emits warning/exceeded events and logs cleanly. Returns true if allowed to proceed.
 */
export function enforcePipelineBudget(pipelineId: string): { allowed: boolean; status: BudgetStatus } {
  const db = getDb();
  const status = getPipelineBudgetStatus(pipelineId);
  if (status.state === 'unlimited' || status.state === 'ok') {
    return { allowed: true, status };
  }

  const pipeline = db.prepare('SELECT id, name, status FROM pipelines WHERE id = ?')
    .get(pipelineId) as { id: string; name: string; status: string } | undefined;
  const pipelineName = pipeline?.name ?? pipelineId;

  if (status.state === 'warning' && status.capUsd !== null && status.percent !== null) {
    // Emit warning once per pipeline via memory guard
    const guardKey = 'budget_warning_emitted';
    const exists = db.prepare(
      "SELECT 1 FROM memory WHERE pipeline_id = ? AND layer = 'project' AND key = ?",
    ).get(pipelineId, guardKey);
    if (!exists) {
      db.prepare(`
        INSERT OR IGNORE INTO memory (id, pipeline_id, layer, key, value, created_at)
        VALUES (?, ?, 'project', ?, ?, ?)
      `).run(
        `mem_bwarn_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        pipelineId,
        guardKey,
        String(status.percent),
        new Date().toISOString(),
      );

      db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
        .run(
          pipelineId,
          logTimestamp(),
          'warning',
          `Budget warning: $${status.spentUsd.toFixed(2)} / $${status.capUsd.toFixed(2)} (${status.percent}%)`,
        );

      eventBus.emit('pipeline:budget_warning', {
        pipelineId,
        pipelineName,
        status: pipeline?.status ?? 'running',
        spentUsd: status.spentUsd,
        capUsd: status.capUsd,
        percent: status.percent,
      });
    }
    return { allowed: true, status };
  }

  if (status.state === 'exceeded' && status.capUsd !== null) {
    db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
      .run(
        pipelineId,
        logTimestamp(),
        'error',
        `Budget cap exceeded ($${status.spentUsd.toFixed(2)} / $${status.capUsd.toFixed(2)}) — pausing autonomous dispatch`,
      );

    db.prepare("UPDATE pipelines SET status = 'paused' WHERE id = ?").run(pipelineId);

    eventBus.emit('pipeline:budget_exceeded', {
      pipelineId,
      pipelineName,
      status: 'paused',
      spentUsd: status.spentUsd,
      capUsd: status.capUsd,
    });

    return { allowed: false, status };
  }

  return { allowed: true, status };
}
