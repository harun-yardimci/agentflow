import { createHmac, timingSafeEqual } from 'node:crypto';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { eventBus } from '../engine/event-bus.js';
import { upsertBlackboardEntry } from '../engine/director-service.js';
import { startPipeline } from '../engine/pipeline-runner.js';
import { bootstrapFactoryProject } from './project-bootstrap-service.js';
import { handleGitHubPrFeedbackEvent } from './pr-feedback-service.js';

export interface WebhookDeliveryRecord {
  id: string;
  source: string;
  eventType: string;
  deliveryId: string | null;
  externalRef: string;
  pipelineId: string | null;
  status: 'processed' | 'ignored' | 'failed';
  summary: string;
  createdAt: string;
}

interface DeliveryRow {
  id: string;
  source: string;
  event_type: string;
  delivery_id: string | null;
  external_ref: string;
  pipeline_id: string | null;
  status: string;
  summary: string;
  created_at: string;
}

function toDelivery(row: DeliveryRow): WebhookDeliveryRecord {
  return {
    id: row.id,
    source: row.source,
    eventType: row.event_type,
    deliveryId: row.delivery_id ?? null,
    externalRef: row.external_ref ?? '',
    pipelineId: row.pipeline_id ?? null,
    status: (row.status as WebhookDeliveryRecord['status']) || 'processed',
    summary: row.summary ?? '',
    createdAt: row.created_at,
  };
}

function readSetting(key: string): string | undefined {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

/**
 * Constant-time HMAC-SHA256 verification compatible with GitHub `X-Hub-Signature-256`
 * (`sha256=<hex>`) and generic `X-AgentFlow-Signature`.
 */
export function verifyWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader) return false;
  const trimmed = signatureHeader.trim();
  const providedHex = trimmed.startsWith('sha256=') ? trimmed.slice(7) : trimmed;
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false;

  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(providedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
  } catch {
    return false;
  }
}

export function listWebhookDeliveries(limit = 30): WebhookDeliveryRecord[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM webhook_deliveries ORDER BY created_at DESC LIMIT ?')
    .all(limit) as DeliveryRow[];
  return rows.map(toDelivery);
}

function recordDelivery(input: {
  source: string;
  eventType: string;
  deliveryId?: string | null;
  externalRef: string;
  pipelineId?: string | null;
  status: 'processed' | 'ignored' | 'failed';
  summary: string;
}): WebhookDeliveryRecord {
  const db = getDb();
  const id = `wh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO webhook_deliveries (
      id, source, event_type, delivery_id, external_ref, pipeline_id, status, summary, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.source,
    input.eventType,
    input.deliveryId ?? null,
    input.externalRef.slice(0, 240),
    input.pipelineId ?? null,
    input.status,
    input.summary.slice(0, 600),
    now,
  );

  const row = db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id) as DeliveryRow;
  return toDelivery(row);
}

function inferBlueprintForText(text: string): string {
  const db = getDb();
  const configured = readSetting('webhook_default_blueprint')?.trim();
  if (configured) {
    const exists = db.prepare('SELECT id FROM blueprints WHERE id = ?').get(configured);
    if (exists) return configured;
  }

  const lower = text.toLowerCase();
  if (/\b(bug|fix|regression|hotfix|crash|error)\b/.test(lower)) return 'bp_existing_repo';
  if (/\b(cli|command line|terminal|script)\b/.test(lower)) return 'bp_cli_tool';
  if (/\b(mobile|ios|android|flutter|react native)\b/.test(lower)) return 'bp_mobile_app';
  if (/\b(api|endpoint|rest|graphql|backend|microservice)\b/.test(lower)) return 'bp_api_service';
  return 'bp_fullstack_saas';
}

export interface GitHubIssueWebhookPayload {
  action?: string;
  issue?: {
    number?: number;
    title?: string;
    body?: string | null;
    html_url?: string;
    labels?: Array<{ name?: string } | string>;
  };
  repository?: {
    full_name?: string;
    name?: string;
  };
}

/**
 * Ambient GitHub Issue → Autonomous Factory trigger:
 * When a GitHub issue is opened or labeled with the configured trigger label (default: `agentflow`),
 * automatically provisions an Autopilot Factory, writes issue metadata to its Blackboard, and starts execution.
 */
export function handleGitHubWebhook(input: {
  eventType: string;
  deliveryId?: string | null;
  payload: GitHubIssueWebhookPayload;
  autoStartOverride?: boolean;
}): { delivery: WebhookDeliveryRecord; pipelineId: string | null } {
  const db = getDb();

  // Deduplicate repeated GitHub deliveries (scoped to source = 'github')
  if (input.deliveryId) {
    const existing = db
      .prepare("SELECT * FROM webhook_deliveries WHERE source = 'github' AND delivery_id = ? LIMIT 1")
      .get(input.deliveryId) as DeliveryRow | undefined;
    if (existing) {
      return { delivery: toDelivery(existing), pipelineId: existing.pipeline_id ?? null };
    }
  }

  // AgentFlow 3.0: Route PR Review, inline review comments, and CI check/workflow failures to PR feedback loop
  if (['pull_request_review', 'pull_request_review_comment', 'check_run', 'workflow_run'].includes(input.eventType)) {
    const prRes = handleGitHubPrFeedbackEvent({
      eventType: input.eventType,
      payload: input.payload as Record<string, unknown>,
      autoStartOverride: input.autoStartOverride,
    });
    const delivery = recordDelivery({
      source: 'github',
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      externalRef: input.payload.repository?.full_name ?? '',
      pipelineId: prRes.pipelineId,
      status: prRes.handled ? 'processed' : 'ignored',
      summary: prRes.summary,
    });
    return { delivery, pipelineId: prRes.pipelineId };
  }

  if (input.eventType !== 'issues') {
    const delivery = recordDelivery({
      source: 'github',
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      externalRef: input.payload.repository?.full_name ?? '',
      status: 'ignored',
      summary: `Ignored unsupported GitHub event '${input.eventType}'`,
    });
    return { delivery, pipelineId: null };
  }

  const action = typeof input.payload.action === 'string' ? input.payload.action : '';
  const issue = input.payload.issue && typeof input.payload.issue === 'object' ? input.payload.issue : undefined;
  const issueTitle = typeof issue?.title === 'string' ? issue.title.trim() : '';
  const issueBody = typeof issue?.body === 'string' ? issue.body : '';
  const repoFull = typeof input.payload.repository?.full_name === 'string' ? input.payload.repository.full_name : 'unknown/repo';
  const issueNum = typeof issue?.number === 'number' ? issue.number : 0;
  const externalRef = `${repoFull}#${issueNum}`;

  if (!issue || !issueTitle || (action !== 'opened' && action !== 'labeled')) {
    const delivery = recordDelivery({
      source: 'github',
      eventType: `issues.${action || 'unknown'}`,
      deliveryId: input.deliveryId,
      externalRef,
      status: 'ignored',
      summary: `Ignored issue action '${action}'`,
    });
    return { delivery, pipelineId: null };
  }

  const triggerLabel = (readSetting('webhook_github_label') ?? 'agentflow').trim().toLowerCase();
  const rawLabels = Array.isArray(issue.labels) ? issue.labels : [];
  const labels = rawLabels
    .map((l) => (typeof l === 'string' ? l : (l && typeof l === 'object' && typeof l.name === 'string' ? l.name : '')).trim().toLowerCase())
    .filter(Boolean);

  if (triggerLabel && !labels.includes(triggerLabel)) {
    const delivery = recordDelivery({
      source: 'github',
      eventType: `issues.${action}`,
      deliveryId: input.deliveryId,
      externalRef,
      status: 'ignored',
      summary: `Issue ${externalRef} missing required label '${triggerLabel}'`,
    });
    return { delivery, pipelineId: null };
  }

  const intent = [
    `GitHub Issue ${externalRef}: ${issueTitle}`,
    typeof issue.html_url === 'string' && issue.html_url ? `Source: ${issue.html_url}` : '',
    '',
    issueBody.trim(),
  ]
    .filter(Boolean)
    .join('\n');

  const blueprintId = inferBlueprintForText(`${issueTitle} ${issueBody} ${labels.join(' ')}`);
  const targetWorkingDir = readSetting('webhook_target_dir')?.trim() || undefined;
  const autoStart = input.autoStartOverride ?? (readSetting('webhook_auto_start') !== 'false');
  const uniqueSlug = !targetWorkingDir
    ? `gh-${(typeof input.payload.repository?.name === 'string' ? input.payload.repository.name : 'repo').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}-${issueNum}-${Date.now().toString(36)}`
    : undefined;

  let boot: ReturnType<typeof bootstrapFactoryProject>;
  try {
    boot = bootstrapFactoryProject({
      name: `${typeof input.payload.repository?.name === 'string' ? input.payload.repository.name : 'GH'} #${issueNum}: ${issueTitle.slice(0, 64)}`,
      intent,
      blueprintId,
      createNew: !targetWorkingDir,
      workingDir: targetWorkingDir,
      slug: uniqueSlug,
      autonomyMode: 'autopilot',
      synthesizeTasks: true,
    });
  } catch (err) {
    recordDelivery({
      source: 'github',
      eventType: `issues.${action}`,
      deliveryId: input.deliveryId,
      externalRef,
      pipelineId: null,
      status: 'failed',
      summary: `Failed to bootstrap factory for ${externalRef}: ${err instanceof Error ? err.message : String(err)}`,
    });
    throw err;
  }

  // Publish issue metadata BEFORE starting Stage 0 tasks so agents immediately see GitHub context
  upsertBlackboardEntry({
    pipelineId: boot.pipeline.id,
    category: 'webhook',
    key: 'github_issue',
    value: JSON.stringify({
      repo: repoFull,
      issueNumber: issueNum,
      url: issue.html_url ?? '',
      labels,
    }),
  });

  const delivery = recordDelivery({
    source: 'github',
    eventType: `issues.${action}`,
    deliveryId: input.deliveryId,
    externalRef,
    pipelineId: boot.pipeline.id,
    status: 'processed',
    summary: `Provisioned autopilot factory '${boot.pipeline.name}' (${blueprintId}) from ${externalRef}`,
  });

  if (autoStart) {
    startPipeline(boot.pipeline.id);
  }

  eventBus.emit('webhook:received', {
    pipelineId: boot.pipeline.id,
    pipelineName: boot.pipeline.name,
    status: boot.pipeline.status,
    source: 'github',
    eventType: `issues.${action}`,
    externalRef,
    action: 'factory_provisioned',
  });

  return { delivery, pipelineId: boot.pipeline.id };
}

/**
 * Generic ambient webhook trigger (for Linear, Slack, CI, or custom HTTP hooks).
 */
export function handleGenericWebhook(input: {
  name: string;
  intent: string;
  source?: string;
  eventType?: string;
  externalRef?: string;
  deliveryId?: string | null;
  blueprintId?: string;
  workingDir?: string;
  autoStart?: boolean;
}): { delivery: WebhookDeliveryRecord; pipelineId: string | null } {
  if (!input.name.trim() || !input.intent.trim()) {
    throw new AppError(400, 'Webhook trigger requires non-empty name and intent');
  }

  const db = getDb();
  const source = input.source?.trim() || 'generic';
  if (input.deliveryId) {
    const existing = db
      .prepare('SELECT * FROM webhook_deliveries WHERE source = ? AND delivery_id = ? LIMIT 1')
      .get(source, input.deliveryId) as DeliveryRow | undefined;
    if (existing) {
      return { delivery: toDelivery(existing), pipelineId: existing.pipeline_id ?? null };
    }
  }

  const blueprintId = input.blueprintId?.trim() || inferBlueprintForText(`${input.name} ${input.intent}`);
  const targetWorkingDir = input.workingDir?.trim() || readSetting('webhook_target_dir')?.trim() || undefined;
  const autoStart = input.autoStart ?? (readSetting('webhook_auto_start') !== 'false');
  const uniqueSlug = !targetWorkingDir
    ? `wh-${input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28)}-${Date.now().toString(36)}`
    : undefined;

  let boot: ReturnType<typeof bootstrapFactoryProject>;
  try {
    boot = bootstrapFactoryProject({
      name: input.name.trim().slice(0, 120),
      intent: input.intent.trim(),
      blueprintId,
      createNew: !targetWorkingDir,
      workingDir: targetWorkingDir,
      slug: uniqueSlug,
      autonomyMode: 'autopilot',
      synthesizeTasks: true,
    });
  } catch (err) {
    recordDelivery({
      source,
      eventType: input.eventType?.trim() || 'trigger',
      deliveryId: input.deliveryId ?? null,
      externalRef: input.externalRef?.trim() || input.name.trim(),
      pipelineId: null,
      status: 'failed',
      summary: `Failed to bootstrap factory: ${err instanceof Error ? err.message : String(err)}`,
    });
    throw err;
  }

  const delivery = recordDelivery({
    source,
    eventType: input.eventType?.trim() || 'trigger',
    deliveryId: input.deliveryId ?? null,
    externalRef: input.externalRef?.trim() || input.name.trim(),
    pipelineId: boot.pipeline.id,
    status: 'processed',
    summary: `Provisioned autopilot factory '${boot.pipeline.name}' (${blueprintId})`,
  });

  if (autoStart) {
    startPipeline(boot.pipeline.id);
  }

  eventBus.emit('webhook:received', {
    pipelineId: boot.pipeline.id,
    pipelineName: boot.pipeline.name,
    status: boot.pipeline.status,
    source: delivery.source,
    eventType: delivery.eventType,
    externalRef: delivery.externalRef,
    action: 'factory_provisioned',
  });

  return { delivery, pipelineId: boot.pipeline.id };
}
