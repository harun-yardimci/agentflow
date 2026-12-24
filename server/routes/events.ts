import { addDetectedGates } from '../services/gate-detection-service.js';
import { GateFieldsSchema } from '../types/api.js';
import { Router } from 'express';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { validate } from '../middleware/validate.js';
import { eventBus, type WildcardEventPayload } from '../engine/event-bus.js';
import {
  createVerificationGate,
  deleteVerificationGate,
  listPipelineGates,
  listTaskGateRuns,
  runVerificationGatesForTask,
} from '../engine/verification-runner.js';
import { getPipelineBudgetStatus } from '../engine/budget-guard.js';

const router = Router();

const getParam = (value: string | string[]): string =>
  Array.isArray(value) ? value[0] ?? '' : value;

const CreateGateSchema = GateFieldsSchema.extend({
  taskId: z.string().nullable().optional(),
  sortOrder: z.number().int().min(0).default(0),
  enabled: z.boolean().default(true),
});

// ─── Real-Time Telemetry SSE Stream ───

const MAX_SSE_CLIENTS = 100;
let activeSseClients = 0;

router.get('/events/stream', (req, res) => {
  if (activeSseClients >= MAX_SSE_CLIENTS) {
    res.status(503).json({ error: 'Too many active telemetry streams' });
    return;
  }

  const filterPipelineId = typeof req.query.pipelineId === 'string' && req.query.pipelineId.trim()
    ? req.query.pipelineId.trim()
    : null;

  activeSseClients += 1;
  let closed = false;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeSseClients = Math.max(0, activeSseClients - 1);
    if (heartbeat) clearInterval(heartbeat);
    unsubscribe?.();
    if (!res.writableEnded) {
      try { res.end(); } catch { /* ignore */ }
    }
  };

  const send = (eventName: string, payload: unknown) => {
    if (closed || res.writableEnded || res.destroyed) return;
    try {
      const ok = res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      // Drop severely stalled clients so slow consumers can't exhaust server memory
      if (!ok && (res.writableLength ?? 0) > 1024 * 1024) {
        cleanup();
      }
    } catch {
      cleanup();
    }
  };

  send('connected', {
    timestamp: new Date().toISOString(),
    pipelineId: filterPipelineId,
  });

  unsubscribe = eventBus.onAny((evt: WildcardEventPayload) => {
    const data = evt.data as { pipelineId?: string };
    if (filterPipelineId && data.pipelineId && data.pipelineId !== filterPipelineId) {
      return;
    }
    send('telemetry', evt);
  });

  heartbeat = setInterval(() => {
    send('heartbeat', { timestamp: new Date().toISOString() });
  }, 15_000);

  req.on('close', cleanup);
  res.on('error', cleanup);
});

// ─── Unified Human-on-the-Loop Attention Inbox ───

export interface AttentionItem {
  id: string;
  kind: 'approval' | 'question' | 'auth_required' | 'verification_failed' | 'budget' | 'delivery' | 'deploy';
  severity: 'high' | 'medium' | 'info';
  pipelineId: string;
  pipelineName: string;
  taskId: string | null;
  taskName: string | null;
  title: string;
  detail: string;
  createdAt: string;
  meta?: Record<string, unknown>;
}

router.get('/attention', (_req, res) => {
  const db = getDb();
  const items: AttentionItem[] = [];

  // 1. Tasks awaiting manual approval
  const approvalRows = db.prepare(`
    SELECT t.id, t.pipeline_id, t.name, t.agent_id, t.model, t.created_at, p.name AS pipeline_name
    FROM tasks t
    JOIN pipelines p ON p.id = t.pipeline_id
    WHERE t.status = 'awaiting_approval' AND t.archived_at IS NULL
    ORDER BY t.created_at DESC
  `).all() as Array<{
    id: string; pipeline_id: string; name: string; agent_id: string; model: string; created_at: string; pipeline_name: string;
  }>;

  for (const r of approvalRows) {
    items.push({
      id: `approval:${r.id}`,
      kind: 'approval',
      severity: 'high',
      pipelineId: r.pipeline_id,
      pipelineName: r.pipeline_name,
      taskId: r.id,
      taskName: r.name,
      title: `Approve "${r.name}"`,
      detail: `${r.agent_id} (${r.model}) is waiting for approval before executing.`,
      createdAt: r.created_at || new Date().toISOString(),
    });
  }

  // 2. Pending interactive questions / permission requests
  const questionRows = db.prepare(`
    SELECT cr.id, cr.task_id, cr.tool_name, cr.question, cr.created_at, t.name AS task_name, t.pipeline_id, p.name AS pipeline_name
    FROM control_requests cr
    JOIN tasks t ON t.id = cr.task_id
    JOIN pipelines p ON p.id = t.pipeline_id
    WHERE cr.status = 'pending' AND t.archived_at IS NULL
    ORDER BY cr.created_at DESC
  `).all() as Array<{
    id: string; task_id: string; tool_name: string; question: string | null; created_at: string; task_name: string; pipeline_id: string; pipeline_name: string;
  }>;

  for (const q of questionRows) {
    items.push({
      id: `question:${q.id}`,
      kind: 'question',
      severity: 'high',
      pipelineId: q.pipeline_id,
      pipelineName: q.pipeline_name,
      taskId: q.task_id,
      taskName: q.task_name,
      title: q.question || `Tool request: ${q.tool_name}`,
      detail: `${q.task_name} is awaiting your interactive response.`,
      createdAt: q.created_at,
      meta: { requestId: q.id, toolName: q.tool_name },
    });
  }

  // 3. Auth-expired tasks
  const authRows = db.prepare(`
    SELECT t.id, t.pipeline_id, t.name, t.model, t.created_at, p.name AS pipeline_name
    FROM tasks t
    JOIN pipelines p ON p.id = t.pipeline_id
    WHERE t.status = 'auth_required' AND t.archived_at IS NULL
  `).all() as Array<{
    id: string; pipeline_id: string; name: string; model: string; created_at: string; pipeline_name: string;
  }>;

  for (const a of authRows) {
    items.push({
      id: `auth:${a.id}`,
      kind: 'auth_required',
      severity: 'high',
      pipelineId: a.pipeline_id,
      pipelineName: a.pipeline_name,
      taskId: a.id,
      taskName: a.name,
      title: `Re-authenticate CLI for "${a.name}"`,
      detail: `Check Docker agent credentials or renew the local login for ${a.model}, then retry.`,
      createdAt: a.created_at || new Date().toISOString(),
    });
  }

  // 4. Failed or blocked tasks (verification exhaustion, guardrail policy blocks, or supervisor escalations)
  const failedOrBlockedRows = db.prepare(`
    SELECT t.id, t.pipeline_id, t.name, t.status, t.verification_status, t.heal_count, t.max_heal_loops, t.created_at, p.name AS pipeline_name
    FROM tasks t
    JOIN pipelines p ON p.id = t.pipeline_id
    WHERE t.status IN ('failed', 'blocked')
      AND t.archived_at IS NULL
  `).all() as Array<{
    id: string;
    pipeline_id: string;
    name: string;
    status: string;
    verification_status: string | null;
    heal_count: number;
    max_heal_loops: number;
    created_at: string;
    pipeline_name: string;
  }>;

  for (const v of failedOrBlockedRows) {
    const isVerifyFail = v.verification_status === 'failed';
    items.push({
      id: isVerifyFail ? `verify:${v.id}` : `blocked:${v.id}`,
      kind: 'verification_failed',
      severity: v.status === 'failed' ? 'high' : 'medium',
      pipelineId: v.pipeline_id,
      pipelineName: v.pipeline_name,
      taskId: v.id,
      taskName: v.name,
      title: isVerifyFail
        ? `Verification failed on "${v.name}"`
        : v.status === 'blocked'
          ? `Task blocked: "${v.name}"`
          : `Task failed: "${v.name}"`,
      detail: isVerifyFail
        ? `Self-heal attempts (${v.heal_count}/${v.max_heal_loops}) exhausted. Inspect gate logs to guide or override.`
        : v.status === 'blocked'
          ? 'Execution halted by a guardrail policy, budget cap, or dependency blocker. Review logs to approve or retry.'
          : 'Task failed execution and requires operator review or guidance.',
      createdAt: v.created_at || new Date().toISOString(),
    });
  }

  // 5. Budget warning / exceeded pipelines (single aggregated SQL query)
  const budgetedPipelines = db.prepare(`
    SELECT
      p.id,
      p.name,
      p.created,
      p.budget_cap_usd AS cap_usd,
      COALESCE(SUM(CASE WHEN t.archived_at IS NULL THEN COALESCE(t.cost_usd, 0) ELSE 0 END), 0)
        + (SELECT COALESCE(SUM(gr.cost_usd), 0) FROM gate_runs gr WHERE gr.pipeline_id = p.id) AS spent_usd
    FROM pipelines p
    LEFT JOIN tasks t ON t.pipeline_id = p.id
    WHERE p.budget_cap_usd IS NOT NULL AND p.budget_cap_usd > 0
    GROUP BY p.id
  `).all() as Array<{ id: string; name: string; created: string; cap_usd: number; spent_usd: number }>;

  for (const bp of budgetedPipelines) {
    const percent = Math.round((bp.spent_usd / bp.cap_usd) * 100);
    const state = bp.spent_usd >= bp.cap_usd
      ? 'exceeded'
      : percent >= 80
        ? 'warning'
        : 'ok';
    if (state === 'exceeded' || state === 'warning') {
      items.push({
        id: `budget:${bp.id}`,
        kind: 'budget',
        severity: state === 'exceeded' ? 'high' : 'medium',
        pipelineId: bp.id,
        pipelineName: bp.name,
        taskId: null,
        taskName: null,
        title: state === 'exceeded'
          ? `Budget cap reached for "${bp.name}"`
          : `Budget at ${percent}% for "${bp.name}"`,
        detail: `Spent $${bp.spent_usd.toFixed(2)} of $${bp.cap_usd.toFixed(2)} cap.`,
        createdAt: bp.created,
        meta: { spentUsd: bp.spent_usd, capUsd: bp.cap_usd, percent },
      });
    }
  }

  // 6. Delivery PRs that cannot continue on their own
  const deliveries = db.prepare(`
    SELECT d.pipeline_id, d.pr_url, d.pr_number, d.detail, d.updated_at, p.name
    FROM delivery_watches d JOIN pipelines p ON p.id = d.pipeline_id
    WHERE d.state = 'attention' AND d.follow_up != 'none'
  `).all() as Array<{ pipeline_id: string; pr_url: string; pr_number: number; detail: string; updated_at: string; name: string }>;
  for (const d of deliveries) {
    items.push({
      id: `delivery:${d.pipeline_id}`,
      kind: 'delivery',
      severity: 'medium',
      pipelineId: d.pipeline_id,
      pipelineName: d.name,
      taskId: null,
      taskName: null,
      title: `PR #${d.pr_number} needs you`,
      detail: d.detail,
      createdAt: d.updated_at,
      meta: { prUrl: d.pr_url },
    });
  }

  // 7. Latest deployment did not go through
  const deployments = db.prepare(`
    SELECT d.pipeline_id, d.status, d.detail, d.finished_at, p.name
    FROM deployments d JOIN pipelines p ON p.id = d.pipeline_id
    WHERE d.status IN ('failed', 'rolled_back', 'down', 'unknown')
      AND d.rowid = (SELECT MAX(rowid) FROM deployments WHERE pipeline_id = d.pipeline_id)
  `).all() as Array<{ pipeline_id: string; status: string; detail: string; finished_at: string; name: string }>;
  const titles: Record<string, string> = {
    failed: 'Deployment failed', rolled_back: 'Deployment was rolled back',
    down: 'The site may be down', unknown: 'Deployment was interrupted',
  };
  for (const d of deployments) {
    items.push({
      id: `deploy:${d.pipeline_id}`,
      kind: 'deploy',
      severity: d.status === 'down' || d.status === 'unknown' ? 'high' : 'medium',
      pipelineId: d.pipeline_id,
      pipelineName: d.name,
      taskId: null,
      taskName: null,
      title: `${titles[d.status]}: "${d.name}"`,
      detail: d.detail,
      createdAt: d.finished_at,
    });
  }

  res.json({ count: items.length, items });
});

// ─── Verification Gate Routes ───

router.get('/pipelines/:id/gates', (req, res) => {
  const pipelineId = getParam(req.params.id);
  const db = getDb();
  const exists = db.prepare('SELECT id FROM pipelines WHERE id = ?').get(pipelineId);
  if (!exists) throw new AppError(404, 'Pipeline not found');

  res.json(listPipelineGates(pipelineId));
});

router.post('/pipelines/:id/gates', validate(CreateGateSchema), (req, res) => {
  const pipelineId = getParam(req.params.id);
  const db = getDb();
  const exists = db.prepare('SELECT id FROM pipelines WHERE id = ?').get(pipelineId);
  if (!exists) throw new AppError(404, 'Pipeline not found');

  const body = req.body as z.infer<typeof CreateGateSchema>;
  const created = createVerificationGate({
    pipelineId,
    taskId: body.taskId ?? null,
    stageIndex: body.stageIndex ?? null,
    name: body.name,
    gateType: body.gateType,
    command: body.command,
    required: body.required,
    timeoutMs: body.timeoutMs,
    sortOrder: body.sortOrder,
    enabled: body.enabled,
  });
  res.status(201).json(created);
});

router.post('/pipelines/:id/gates/detect', (req, res) => {
  const pipelineId = getParam(req.params.id);
  const row = getDb().prepare('SELECT working_dir FROM pipelines WHERE id = ?')
    .get(pipelineId) as { working_dir: string } | undefined;
  if (!row) throw new AppError(404, 'Pipeline not found');

  const added = addDetectedGates(pipelineId, row.working_dir);
  res.json({ added, gates: listPipelineGates(pipelineId) });
});

router.delete('/gates/:gateId', (req, res) => {
  const deleted = deleteVerificationGate(getParam(req.params.gateId));
  if (!deleted) throw new AppError(404, 'Verification gate not found');
  res.json({ deleted: true });
});

router.get('/tasks/:id/gate-runs', (req, res) => {
  const taskId = getParam(req.params.id);
  const db = getDb();
  const exists = db.prepare('SELECT id FROM tasks WHERE id = ?').get(taskId);
  if (!exists) throw new AppError(404, 'Task not found');

  res.json(listTaskGateRuns(taskId));
});

router.post('/tasks/:id/verify', async (req, res, next) => {
  try {
    const taskId = getParam(req.params.id);
    const db = getDb();
    const task = db.prepare(
      'SELECT id, pipeline_id, name, stage, worktree_path, working_dir, current_run_id, iteration FROM tasks WHERE id = ?',
    ).get(taskId) as {
      id: string; pipeline_id: string; name: string; stage: number;
      worktree_path: string | null; working_dir: string | null; current_run_id: string | null; iteration: number;
    } | undefined;
    if (!task) throw new AppError(404, 'Task not found');

    const pipeline = db.prepare('SELECT working_dir FROM pipelines WHERE id = ?')
      .get(task.pipeline_id) as { working_dir: string } | undefined;

    const workingDir = (task.worktree_path && existsSync(task.worktree_path))
      ? task.worktree_path
      : (task.working_dir || pipeline?.working_dir || process.cwd());

    const summary = await runVerificationGatesForTask({
      pipelineId: task.pipeline_id,
      taskId: task.id,
      taskName: task.name,
      stage: task.stage,
      workingDir,
      runId: task.current_run_id,
      attemptNumber: Math.max(1, task.iteration),
    });

    res.json(summary);
  } catch (err) {
    next(err);
  }
});

// ─── Budget Status Endpoint ───

router.get('/pipelines/:id/budget', (req, res) => {
  const pipelineId = getParam(req.params.id);
  const db = getDb();
  const exists = db.prepare('SELECT id FROM pipelines WHERE id = ?').get(pipelineId);
  if (!exists) throw new AppError(404, 'Pipeline not found');

  res.json(getPipelineBudgetStatus(pipelineId));
});

export default router;
