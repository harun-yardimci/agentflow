import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { eventBus } from './event-bus.js';
import { pausePipeline, startPipeline, steerTaskMidRun } from './pipeline-runner.js';
import { runStageMergeTrain } from './merge-train.js';
import { recalcPipelineStatus } from '../services/pipeline-service.js';
import { getPipelineBudgetStatus } from './budget-guard.js';
import { workerPool } from './worker-pool.js';
import { runTask } from './task-runner.js';
import { rankDocumentsBm25 } from '../lib/bm25.js';

export interface BlackboardEntry {
  id: string;
  pipelineId: string;
  taskId: string | null;
  agentId: string | null;
  category: string;
  key: string;
  value: string;
  createdAt: string;
  updatedAt: string;
}

interface BlackboardRow {
  id: string;
  pipeline_id: string;
  task_id: string | null;
  agent_id: string | null;
  category: string;
  key: string;
  value: string;
  created_at: string;
  updated_at: string;
}

export interface DirectiveResult {
  action: 'paused' | 'resumed' | 'budget_updated' | 'merge_train' | 'task_steered' | 'task_injected';
  summary: string;
  taskId?: string;
  details?: Record<string, unknown>;
}

function toBlackboard(row: BlackboardRow): BlackboardEntry {
  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    taskId: row.task_id ?? null,
    agentId: row.agent_id ?? null,
    category: row.category,
    key: row.key,
    value: row.value,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listBlackboard(pipelineId: string, category?: string): BlackboardEntry[] {
  const db = getDb();
  const exists = db.prepare('SELECT id FROM pipelines WHERE id = ?').get(pipelineId);
  if (!exists) throw new AppError(404, 'Pipeline not found');

  const rows = category
    ? db.prepare('SELECT * FROM blackboard_entries WHERE pipeline_id = ? AND category = ? ORDER BY updated_at DESC').all(pipelineId, category) as BlackboardRow[]
    : db.prepare('SELECT * FROM blackboard_entries WHERE pipeline_id = ? ORDER BY updated_at DESC').all(pipelineId) as BlackboardRow[];

  return rows.map(toBlackboard);
}

/**
 * Retrieve the most semantically relevant Blackboard entries for a task via BM25,
 * always keeping recent high-priority `contract`/`spec`/`directive` entries in context.
 */
export function searchBlackboardSemantic(
  pipelineId: string,
  queryText: string,
  limit = 12,
): BlackboardEntry[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM blackboard_entries WHERE pipeline_id = ? ORDER BY updated_at DESC LIMIT 80')
    .all(pipelineId) as BlackboardRow[];

  if (rows.length === 0) return [];
  const entries = rows.map(toBlackboard);
  if (entries.length <= limit) return entries;

  const ranked = rankDocumentsBm25(
    queryText,
    entries.map((entry) => ({
      item: entry,
      text: `${entry.category} ${entry.key} ${entry.value}`,
      boost: entry.category === 'contract' || entry.category === 'spec' || entry.category === 'directive' ? 1.5 : 1.0,
    })),
    { limit },
  ).map((r) => r.item);

  // Fill any remaining slots with the newest entries (preserving pinned contracts/directives)
  const seen = new Set(ranked.map((e) => e.id));
  const combined = [...ranked];
  for (const entry of entries) {
    if (combined.length >= limit) break;
    if (!seen.has(entry.id)) {
      combined.push(entry);
      seen.add(entry.id);
    }
  }
  return combined;
}

export function upsertBlackboardEntry(input: {
  pipelineId: string;
  taskId?: string | null;
  agentId?: string | null;
  category?: string;
  key: string;
  value: string;
}): BlackboardEntry {
  const db = getDb();
  const exists = db.prepare('SELECT id FROM pipelines WHERE id = ?').get(input.pipelineId);
  if (!exists) throw new AppError(404, 'Pipeline not found');

  const now = new Date().toISOString();
  const category = input.category?.trim() || 'note';
  const id = `bb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  db.prepare(`
    INSERT INTO blackboard_entries (id, pipeline_id, task_id, agent_id, category, key, value, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pipeline_id, category, key) DO UPDATE SET
      value = excluded.value,
      task_id = COALESCE(excluded.task_id, blackboard_entries.task_id),
      agent_id = COALESCE(excluded.agent_id, blackboard_entries.agent_id),
      updated_at = excluded.updated_at
  `).run(
    id,
    input.pipelineId,
    input.taskId ?? null,
    input.agentId ?? null,
    category,
    input.key.trim(),
    input.value,
    now,
    now,
  );

  const row = db.prepare(
    'SELECT * FROM blackboard_entries WHERE pipeline_id = ? AND category = ? AND key = ?',
  ).get(input.pipelineId, category, input.key.trim()) as BlackboardRow;
  return toBlackboard(row);
}

function inferAgentForDirective(directive: string): string {
  const lower = directive.toLowerCase();
  if (/\b(test|qa|verify|audit|security|regression|e2e|playwright|vitest)\b/i.test(lower)) return 'qa';
  if (/\b(ui|ux|css|design|layout|screen|button|component|theme|responsive|arayuz|tasarim)\b/i.test(lower)) return 'designer';
  if (/\b(deploy|docker|ci|cd|release|pr|infra|cloudflare|vercel|env)\b/i.test(lower)) return 'deploy';
  if (/\b(spec|architect|schema|contract|plan|design doc|mimari)\b/i.test(lower)) return 'architect';
  if (/\b(research|competitor|market|analyze|araştır)\b/i.test(lower)) return 'research';
  return 'developer';
}

/**
 * Director live directive handler: lets the operator steer a running factory
 * with natural language commands (pause/resume/budget/merge-train or inject an
 * aligned autonomous task directly into the active pipeline).
 */
export function handleDirectorDirective(
  pipelineId: string,
  directiveRaw: string,
  options?: { autoStart?: boolean },
): DirectiveResult {
  const db = getDb();
  const directive = directiveRaw.trim();
  if (!directive) throw new AppError(400, 'Directive cannot be empty');

  const pipeline = db.prepare(
    'SELECT id, name, status, autonomy_mode FROM pipelines WHERE id = ?',
  ).get(pipelineId) as { id: string; name: string; status: string; autonomy_mode: string } | undefined;
  if (!pipeline) throw new AppError(404, 'Pipeline not found');

  const lower = directive.toLowerCase();

  // 1. Pause command (anchored so natural task briefs like "Pause animations on hover" inject as tasks)
  if (/^(pause|stop|halt|duraklat|durdur)(?:\s+(?:factory|pipeline|all|now|fabrika|fabrikayı|fabrikayi))?\s*[.!]?$/i.test(lower)) {
    const count = pausePipeline(pipelineId);
    eventBus.emit('director:directive', {
      pipelineId,
      pipelineName: pipeline.name,
      status: 'paused',
      directive,
      action: 'paused',
    });
    return { action: 'paused', summary: `Paused ${count} active task(s).` };
  }

  // 2. Resume / start command (anchored so prompts like "Start building auth" inject as tasks)
  if (/^(resume|start|run|continue|devam(?:\s+et)?|baslat|başlat)(?:\s+(?:factory|pipeline|all|now|fabrika|fabrikayı|fabrikayi))?\s*[.!]?$/i.test(lower)) {
    const result = startPipeline(pipelineId);
    eventBus.emit('director:directive', {
      pipelineId,
      pipelineName: pipeline.name,
      status: 'running',
      directive,
      action: 'resumed',
    });
    return {
      action: 'resumed',
      summary: result.blocked ?? `Started ${result.started.length} task(s).`,
      details: result,
    };
  }

  // 3. Budget cap command (anchored, e.g. "budget $25", "set budget to 20", "bütçe 20")
  const budgetMatch = lower.match(/^(?:set\s+)?(?:budget|bütçe|butce|cap)(?:\s+(?:to|=|:))?\s*\$?(\d+(?:\.\d+)?)\s*$/i);
  if (budgetMatch) {
    const cap = Number.parseFloat(budgetMatch[1]!);
    if (Number.isFinite(cap) && cap > 0) {
      db.prepare('UPDATE pipelines SET budget_cap_usd = ? WHERE id = ?').run(cap, pipelineId);
      db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
        .run(pipelineId, logTimestamp(), 'info', `Director updated budget cap to $${cap.toFixed(2)}`);
      eventBus.emit('director:directive', {
        pipelineId,
        pipelineName: pipeline.name,
        status: pipeline.status,
        directive,
        action: 'budget_updated',
      });
      return { action: 'budget_updated', summary: `Budget cap set to $${cap.toFixed(2)}.`, details: { budgetCapUsd: cap } };
    }
  }

  // 4. Merge train command (anchored so prompts like "Integrate Stripe webhooks" inject as tasks)
  if (/^(?:run\s+)?(?:merge(?:\s+train)?|integrate|birlestir|birleştir)(?:\s+(?:branches|now|stage|all))?\s*[.!]?$/i.test(lower)) {
    const train = runStageMergeTrain(pipelineId);
    eventBus.emit('director:directive', {
      pipelineId,
      pipelineName: pipeline.name,
      status: pipeline.status,
      directive,
      action: 'merge_train',
    });
    return {
      action: 'merge_train',
      summary: train.conflictTaskId
        ? `Merge train hit a conflict and spawned fixer ${train.fixerTaskId}.`
        : `Merged ${train.mergedTaskIds.length} branch(es) into ${train.integrationBranch}.`,
      details: { ...train },
    };
  }

  // 4b. Mid-run steering command (`steer <directive>` / `yönlendir <directive>`)
  // Deliberately avoids matching plain English words like "Redirect /login to /dashboard"
  const steerMatch = directive.match(/^(?:steer|yönlendir|yonlendir)\s*[:\-]?\s+(.+)$/i);
  if (steerMatch?.[1]) {
    const steerText = steerMatch[1].trim();
    const runningTasks = db
      .prepare("SELECT id, name FROM tasks WHERE pipeline_id = ? AND status = 'running' AND archived_at IS NULL")
      .all(pipelineId) as Array<{ id: string; name: string }>;
    if (runningTasks.length > 0) {
      const steeredIds: string[] = [];
      for (const rt of runningTasks) {
        steerTaskMidRun(rt.id, steerText, { autoStart: options?.autoStart });
        steeredIds.push(rt.id);
      }
      upsertBlackboardEntry({
        pipelineId,
        category: 'steering',
        key: `steer_${Date.now()}`,
        value: steerText,
      });
      eventBus.emit('director:directive', {
        pipelineId,
        pipelineName: pipeline.name,
        status: 'running',
        directive: steerText,
        action: 'task_steered',
      });
      return {
        action: 'task_steered',
        summary: `Steered ${steeredIds.length} active agent(s) mid-run: "${steerText.slice(0, 80)}"`,
        details: { steeredIds },
      };
    }
  }

  // 5. Default: Inject an aligned autonomous task into the active stage + post to blackboard
  const preferredAgent = inferAgentForDirective(directive);
  const agentRow = (db.prepare('SELECT id, name, default_model FROM agents WHERE id = ?').get(preferredAgent)
    ?? db.prepare('SELECT id, name, default_model FROM agents LIMIT 1').get()) as {
      id: string;
      name: string;
      default_model: string;
    } | undefined;

  if (!agentRow) {
    throw new AppError(400, 'No agents configured in database');
  }

  const stages = db.prepare(
    'SELECT id, sort_order FROM pipeline_stages WHERE pipeline_id = ? ORDER BY sort_order ASC',
  ).all(pipelineId) as Array<{ id: string; sort_order: number }>;

  const activeStageRow = db.prepare(
    "SELECT stage FROM tasks WHERE pipeline_id = ? AND status IN ('running', 'queued') AND archived_at IS NULL ORDER BY stage ASC LIMIT 1",
  ).get(pipelineId) as { stage: number } | undefined;

  const targetStage = activeStageRow?.stage ?? Math.min(1, Math.max(0, stages.length - 1));
  const targetStageId = stages[targetStage]?.id ?? null;

  const maxSortRow = db.prepare(
    'SELECT COALESCE(MAX(sort_order), -1) AS mx FROM tasks WHERE pipeline_id = ?',
  ).get(pipelineId) as { mx: number };

  const taskId = `t_dir_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const shortTitle = directive.length > 56 ? `${directive.slice(0, 53)}...` : directive;
  const approval = pipeline.autonomy_mode === 'supervised' ? 'manual' : 'auto';
  const initialStatus = approval === 'auto' ? 'queued' : 'awaiting_approval';

  db.prepare(`
    INSERT INTO tasks (
      id, pipeline_id, name, agent_id, model, approval, status,
      stage, stage_id, input, original_input, current_input,
      sort_order, timeout_ms, task_type, priority, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1800000, 'spawned', 'high', ?)
  `).run(
    taskId,
    pipelineId,
    `Director: ${shortTitle}`,
    agentRow.id,
    agentRow.default_model,
    approval,
    initialStatus,
    targetStage,
    targetStageId,
    directive,
    directive,
    directive,
    (maxSortRow.mx ?? -1) + 1,
    logTimestamp(),
  );

  upsertBlackboardEntry({
    pipelineId,
    taskId,
    agentId: agentRow.id,
    category: 'directive',
    key: `dir_${Date.now()}`,
    value: directive,
  });

  db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
    .run(pipelineId, logTimestamp(), 'info', `Director injected task '${shortTitle}' → ${agentRow.name} (${agentRow.default_model})`);

  recalcPipelineStatus(pipelineId);

  eventBus.emit('director:directive', {
    pipelineId,
    pipelineName: pipeline.name,
    status: pipeline.status,
    directive,
    action: 'task_injected',
  });

  if (options?.autoStart !== false && initialStatus === 'queued') {
    workerPool.enqueue({
      taskId,
      pipelineId,
      taskName: `Director: ${shortTitle}`,
      execute: () => runTask(taskId),
    });
    db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(pipelineId);
  }

  return {
    action: 'task_injected',
    taskId,
    summary: `Injected '${shortTitle}' assigned to ${agentRow.name} (${agentRow.default_model}).`,
    details: { agentId: agentRow.id, model: agentRow.default_model, status: initialStatus },
  };
}

export interface SupervisorResult {
  action: 'ignored' | 'recovery_task_injected' | 'escalated_attention';
  reason: string;
  recoveryTaskId?: string;
}

/**
 * AgentFlow 2.1 Autonomous Supervisor:
 * Evaluates terminal task failures in autopilot mode. Prevents infinite loops (max 1 recovery
 * per source task, skips if budget cap reached) and either injects a focused escalated recovery
 * task or logs a clear diagnosis to the Blackboard + Attention escalation event.
 */
export function evaluateSupervisorRecovery(
  pipelineId: string,
  failedTaskId: string,
  errorMessage: string,
  options?: { autoStart?: boolean },
): SupervisorResult {
  const db = getDb();
  const pipeline = db.prepare(
    'SELECT id, name, status, autonomy_mode FROM pipelines WHERE id = ?',
  ).get(pipelineId) as { id: string; name: string; status: string; autonomy_mode: string } | undefined;

  if (!pipeline || pipeline.autonomy_mode !== 'autopilot') {
    return { action: 'ignored', reason: 'Supervisor recovery only runs in autopilot mode' };
  }

  const failedTask = db.prepare(
    'SELECT id, name, agent_id, model, stage, stage_id, owned_paths_json, input, use_worktree, source_task_id FROM tasks WHERE id = ? AND pipeline_id = ?',
  ).get(failedTaskId, pipelineId) as {
    id: string;
    name: string;
    agent_id: string;
    model: string;
    stage: number;
    stage_id: string | null;
    owned_paths_json?: string;
    input: string;
    use_worktree: number;
    source_task_id: string | null;
  } | undefined;

  if (!failedTask) {
    return { action: 'ignored', reason: 'Failed task not found' };
  }

  // Never recurse on an already-spawned Supervisor recovery task
  if (failedTask.name.startsWith('Supervisor Fix:')) {
    const reason = `Supervisor recovery task '${failedTask.name}' also failed — escalating to operator.`;
    upsertBlackboardEntry({
      pipelineId,
      taskId: failedTaskId,
      category: 'supervisor',
      key: `escalation_${failedTaskId}`,
      value: `${reason} Error: ${errorMessage.slice(0, 400)}`,
    });
    eventBus.emit('supervisor:intervention', {
      pipelineId: pipeline.id,
      pipelineName: pipeline.name,
      status: pipeline.status,
      taskId: failedTaskId,
      taskName: failedTask.name,
      action: 'escalated_attention',
      reason,
    });
    return { action: 'escalated_attention', reason };
  }

  // Check if a Supervisor recovery task was already created for this task
  const existingRecovery = db.prepare(
    "SELECT id FROM tasks WHERE pipeline_id = ? AND source_task_id = ? AND name LIKE 'Supervisor Fix:%' LIMIT 1",
  ).get(pipelineId, failedTaskId) as { id: string } | undefined;

  if (existingRecovery) {
    return { action: 'ignored', reason: `Recovery task ${existingRecovery.id} already spawned` };
  }

  // Respect pipeline budget cap
  const budget = getPipelineBudgetStatus(pipelineId);
  if (budget.state === 'exceeded') {
    const reason = `Budget cap reached ($${budget.spentUsd.toFixed(2)} / $${budget.capUsd?.toFixed(2) ?? '?'}); escalating instead of spawning recovery.`;
    upsertBlackboardEntry({
      pipelineId,
      taskId: failedTaskId,
      category: 'supervisor',
      key: `budget_halt_${failedTaskId}`,
      value: reason,
    });
    eventBus.emit('supervisor:intervention', {
      pipelineId: pipeline.id,
      pipelineName: pipeline.name,
      status: pipeline.status,
      taskId: failedTaskId,
      taskName: failedTask.name,
      action: 'escalated_attention',
      reason,
    });
    return { action: 'escalated_attention', reason };
  }

  // Pick escalated model for recovery (respecting enabled models table when populated)
  const agentRow = db.prepare(
    'SELECT id, name, default_model, escalation_model FROM agents WHERE id = ?',
  ).get(failedTask.agent_id) as {
    id: string;
    name: string;
    default_model: string;
    escalation_model?: string | null;
  } | undefined;

  let recoveryModel = failedTask.model;
  const preferredEscalation = agentRow?.escalation_model?.trim();
  try {
    const totalModels = db.prepare('SELECT COUNT(*) AS c FROM models').get() as { c: number };
    if (totalModels.c === 0) {
      recoveryModel = preferredEscalation || (failedTask.model !== 'claude:opus' ? 'claude:opus' : failedTask.model);
    } else {
      const enabledSet = new Set(
        (db.prepare('SELECT id FROM models WHERE enabled = 1').all() as Array<{ id: string }>).map((m) => m.id),
      );
      if (preferredEscalation && enabledSet.has(preferredEscalation)) {
        recoveryModel = preferredEscalation;
      } else if (enabledSet.has('claude:opus') && failedTask.model !== 'claude:opus') {
        recoveryModel = 'claude:opus';
      } else {
        const provider = failedTask.model.split(':')[0] ?? '';
        const providerTop = db.prepare(
          'SELECT id FROM models WHERE provider = ? AND enabled = 1 AND legacy = 0 ORDER BY sort_order ASC LIMIT 1',
        ).get(provider) as { id: string } | undefined;
        recoveryModel = providerTop?.id ?? failedTask.model;
      }
    }
  } catch {
    recoveryModel = preferredEscalation || failedTask.model;
  }

  const recoveryId = `t_sup_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const recoveryName = `Supervisor Fix: ${failedTask.name.slice(0, 64)}`;
  const maxSortRow = db.prepare(
    'SELECT COALESCE(MAX(sort_order), -1) AS mx FROM tasks WHERE pipeline_id = ?',
  ).get(pipelineId) as { mx: number };

  const recoveryPrompt = [
    `## Autonomous Supervisor Recovery`,
    `The upstream task "${failedTask.name}" failed after automated retries.`,
    ``,
    `### Failure Diagnostics`,
    errorMessage.trim().slice(0, 1800) || '(no error output captured)',
    ``,
    `### Recovery Instructions`,
    `1. Inspect the workspace and diagnose the root cause of the failure above.`,
    `2. Apply the minimal, cleanest fix within the task's scope and verify all build/test checks pass.`,
    `3. Publish a concise root-cause note using [BLACKBOARD key="fix_${failedTask.id.slice(-6)}" category="supervisor"]...[/BLACKBOARD].`,
    ``,
    `### Original Task Brief`,
    failedTask.input.slice(0, 2000),
  ].join('\n');

  db.prepare(`
    INSERT INTO tasks (
      id, pipeline_id, name, agent_id, model, approval, status,
      stage, stage_id, input, original_input, current_input,
      sort_order, timeout_ms, task_type, source_task_id, priority,
      owned_paths_json, escalated_from_model, use_worktree, created_at
    ) VALUES (?, ?, ?, ?, ?, 'auto', 'queued', ?, ?, ?, ?, ?, ?, 1800000, 'spawned', ?, 'urgent', ?, ?, ?, ?)
  `).run(
    recoveryId,
    pipelineId,
    recoveryName,
    failedTask.agent_id,
    recoveryModel,
    failedTask.stage,
    failedTask.stage_id,
    recoveryPrompt,
    recoveryPrompt,
    recoveryPrompt,
    (maxSortRow.mx ?? -1) + 1,
    failedTaskId,
    failedTask.owned_paths_json ?? '[]',
    failedTask.model,
    failedTask.use_worktree,
    logTimestamp(),
  );

  const reason = `Injected escalated recovery task '${recoveryName}' (${recoveryModel}) after failure of '${failedTask.name}'.`;
  upsertBlackboardEntry({
    pipelineId,
    taskId: recoveryId,
    agentId: failedTask.agent_id,
    category: 'supervisor',
    key: `recovery_${failedTaskId}`,
    value: `${reason} Error: ${errorMessage.slice(0, 300)}`,
  });

  db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
    .run(pipelineId, logTimestamp(), 'warning', `[Supervisor] ${reason}`);

  recalcPipelineStatus(pipelineId);

  eventBus.emit('supervisor:intervention', {
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    status: 'running',
    taskId: failedTaskId,
    taskName: failedTask.name,
    action: 'recovery_task_injected',
    reason,
    recoveryTaskId: recoveryId,
  });

  if (options?.autoStart !== false) {
    workerPool.enqueue({
      taskId: recoveryId,
      pipelineId,
      taskName: recoveryName,
      execute: () => runTask(recoveryId),
    });
    db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(pipelineId);
  }

  return { action: 'recovery_task_injected', reason, recoveryTaskId: recoveryId };
}

/** Register event listener so autopilot factories automatically trigger Supervisor diagnosis on terminal task failures */
export function setupSupervisorListener(): void {
  eventBus.on('task:failed', (data) => {
    try {
      evaluateSupervisorRecovery(data.pipelineId, data.taskId, data.error);
    } catch (err) {
      console.warn(`[Supervisor] Evaluation skipped for ${data.taskId}:`, (err as Error).message);
    }
  });
}
