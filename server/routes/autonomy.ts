import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { AppError } from '../middleware/error-handler.js';
import { getDb } from '../db/connection.js';
import { decrypt } from '../lib/crypto.js';
import {
  createPlaybook,
  deletePlaybook,
  listPlaybooks,
  updatePlaybook,
} from '../services/playbook-service.js';
import {
  createGuardrailPolicy,
  deleteGuardrailPolicy,
  evaluateTaskPolicy,
  listGuardrailPolicies,
  updateGuardrailPolicy,
} from '../safety/policy-engine.js';
import { getModelPerformanceStats, selectAdaptiveModel } from '../engine/model-router.js';
import { getDurableQueueStatus, recoverDurableQueue } from '../engine/durable-queue.js';
import {
  getFactoryEvalScorecard,
  listLiveBenchmarkScenarios,
  runFactoryEvalSuite,
  runLiveBenchmarkSuite,
} from '../services/eval-service.js';
import { startPipeline } from '../engine/pipeline-runner.js';
import {
  createManualCheckpoint,
  forkTaskFromCheckpoint,
  listTaskCheckpoints,
  rollbackTaskToCheckpoint,
} from '../services/checkpoint-service.js';
import {
  getGateArtifactFile,
  getPlaywrightStatus,
  listTaskGateArtifacts,
} from '../engine/browser-qa-runner.js';
import {
  buildAgentSandboxImage,
  getDockerSandboxStatus,
} from '../executor/docker-sandbox.js';
import {
  checkLoginRateLimit,
  clearAuthSessionCookie,
  clearLoginFailures,
  disableRemoteAuth,
  getLoginClientKey,
  getRemoteAuthStatus,
  recordLoginFailure,
  resolveActiveApiToken,
  rotateRemoteApiToken,
  setAuthSessionCookie,
  verifyTokenConstantTime,
} from '../middleware/auth-middleware.js';
import {
  handleGenericWebhook,
  handleGitHubWebhook,
  listWebhookDeliveries,
  verifyWebhookSignature,
  type GitHubIssueWebhookPayload,
} from '../services/webhook-service.js';
import { workerPool } from '../engine/worker-pool.js';
import { runTask } from '../engine/task-runner.js';

const router = Router();
const getParam = (value: string | string[]): string =>
  Array.isArray(value) ? value[0] ?? '' : value;

// ─── Playbooks (Cross-Project Episodic Memory) ───

const CreatePlaybookSchema = z.object({
  title: z.string().trim().min(1).max(160),
  category: z.enum(['lesson', 'style', 'fix', 'architecture', 'security']).default('lesson'),
  triggerPattern: z.string().max(240).default('*'),
  guidance: z.string().trim().min(1).max(2000),
  confidence: z.number().min(0.1).max(1).optional(),
  enabled: z.boolean().optional(),
});

const UpdatePlaybookSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  category: z.enum(['lesson', 'style', 'fix', 'architecture', 'security']).optional(),
  triggerPattern: z.string().max(240).optional(),
  guidance: z.string().trim().min(1).max(2000).optional(),
  confidence: z.number().min(0.1).max(1).optional(),
  enabled: z.boolean().optional(),
});

router.get('/playbooks', (req, res) => {
  const category = typeof req.query.category === 'string' ? req.query.category : undefined;
  res.json(listPlaybooks({ category }));
});

router.post('/playbooks', validate(CreatePlaybookSchema), (req, res) => {
  const body = req.body as z.infer<typeof CreatePlaybookSchema>;
  res.status(201).json(createPlaybook(body));
});

router.put('/playbooks/:id', validate(UpdatePlaybookSchema), (req, res) => {
  const id = getParam(req.params.id);
  const body = req.body as z.infer<typeof UpdatePlaybookSchema>;
  res.json(updatePlaybook(id, body));
});

router.delete('/playbooks/:id', (req, res) => {
  const deleted = deletePlaybook(getParam(req.params.id));
  if (!deleted) throw new AppError(404, 'Playbook not found');
  res.json({ deleted: true });
});

// ─── Risk-Based Guardrail Policies ───

const CreatePolicySchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.enum(['dependency', 'database', 'secrets', 'git_push', 'deploy', 'network']),
  pattern: z.string().trim().min(1).max(500),
  action: z.enum(['allow', 'warn', 'require_approval', 'block']).default('require_approval'),
  description: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
});

const UpdatePolicySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  category: z.enum(['dependency', 'database', 'secrets', 'git_push', 'deploy', 'network']).optional(),
  pattern: z.string().trim().min(1).max(500).optional(),
  action: z.enum(['allow', 'warn', 'require_approval', 'block']).optional(),
  description: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
});

const EvaluatePolicySchema = z.object({
  text: z.string().max(50_000),
  changedFiles: z.array(z.string()).optional(),
});

router.get('/policies', (_req, res) => {
  res.json(listGuardrailPolicies());
});

router.post('/policies', validate(CreatePolicySchema), (req, res) => {
  const body = req.body as z.infer<typeof CreatePolicySchema>;
  res.status(201).json(createGuardrailPolicy(body));
});

router.put('/policies/:id', validate(UpdatePolicySchema), (req, res) => {
  const id = getParam(req.params.id);
  const body = req.body as z.infer<typeof UpdatePolicySchema>;
  res.json(updateGuardrailPolicy(id, body));
});

router.delete('/policies/:id', (req, res) => {
  const deleted = deleteGuardrailPolicy(getParam(req.params.id));
  if (!deleted) throw new AppError(404, 'Guardrail policy not found');
  res.json({ deleted: true });
});

router.post('/policies/evaluate', validate(EvaluatePolicySchema), (req, res) => {
  const body = req.body as z.infer<typeof EvaluatePolicySchema>;
  res.json(evaluateTaskPolicy(body));
});

// ─── Adaptive Model Router Preview ───

const RoutePreviewSchema = z.object({
  pipelineId: z.string().default(''),
  taskName: z.string().min(1).max(200),
  prompt: z.string().max(20_000).default(''),
  currentModel: z.string().min(1).max(120),
  tags: z.array(z.string()).optional(),
  ownedPaths: z.array(z.string()).optional(),
  healCount: z.number().int().min(0).optional(),
});

router.post('/model-router/preview', validate(RoutePreviewSchema), (req, res) => {
  const body = req.body as z.infer<typeof RoutePreviewSchema>;
  res.json(selectAdaptiveModel({ ...body, force: true }));
});

// ─── Time-Travel Checkpoints & Fork ───

const CreateCheckpointSchema = z.object({
  label: z.string().trim().max(140).optional(),
}).optional().default({});

const ForkCheckpointSchema = z.object({
  directive: z.string().trim().min(1).max(6000),
  autoStart: z.boolean().optional(),
});

router.get('/tasks/:id/checkpoints', (req, res) => {
  res.json(listTaskCheckpoints(getParam(req.params.id)));
});

router.post('/tasks/:id/checkpoints', validate(CreateCheckpointSchema), (req, res) => {
  const body = req.body as z.infer<typeof CreateCheckpointSchema>;
  res.status(201).json(createManualCheckpoint(getParam(req.params.id), body.label));
});

router.post('/tasks/:id/checkpoints/:checkpointId/rollback', (req, res) => {
  const result = rollbackTaskToCheckpoint(
    getParam(req.params.id),
    getParam(req.params.checkpointId),
  );
  res.json(result);
});

router.post('/tasks/:id/checkpoints/:checkpointId/fork', validate(ForkCheckpointSchema), (req, res) => {
  const taskId = getParam(req.params.id);
  const checkpointId = getParam(req.params.checkpointId);
  const body = req.body as z.infer<typeof ForkCheckpointSchema>;
  const result = forkTaskFromCheckpoint({
    taskId,
    checkpointId,
    directive: body.directive,
  });

  if (body.autoStart) {
    workerPool.enqueue({
      taskId: result.forkedTaskId,
      pipelineId: result.checkpoint.pipelineId,
      taskName: `Fork (${result.branchName})`,
      execute: () => runTask(result.forkedTaskId),
    });
  }

  res.status(201).json(result);
});

// ─── Browser QA Gate Artifacts (Screenshots & Logs) ───

router.get('/tasks/:id/gate-artifacts', (req, res) => {
  res.json(listTaskGateArtifacts(getParam(req.params.id)));
});

router.get('/gate-artifacts/:artifactId/raw', (req, res) => {
  const file = getGateArtifactFile(getParam(req.params.artifactId));
  res.type(file.mimeType);
  res.sendFile(file.filePath);
});

// ─── Ephemeral Docker Sandbox Status & Image Builder ───

router.get('/sandbox/status', async (req, res, next) => {
  try {
    const refresh = req.query.refresh === 'true';
    res.json(await getDockerSandboxStatus(refresh));
  } catch (err) {
    next(err);
  }
});

const BuildSandboxImageSchema = z.object({
  imageTag: z.string().trim().min(1).max(160).optional(),
}).optional().default({});

router.post('/sandbox/build', validate(BuildSandboxImageSchema), async (req, res, next) => {
  try {
    const body = req.body as z.infer<typeof BuildSandboxImageSchema>;
    const result = await buildAgentSandboxImage(body.imageTag);
    res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/autonomy/playwright/status', async (_req, res, next) => {
  try {
    res.json(await getPlaywrightStatus());
  } catch (err) {
    next(err);
  }
});

// ─── Ambient Webhooks & GitHub Issue → Factory Triggers ───

function enforceWebhookAuth(req: Request, signatureHeader: string | undefined): void {
  const db = getDb();
  const secretRow = db
    .prepare("SELECT value FROM settings WHERE key = 'webhook_secret'")
    .get() as { value: string } | undefined;
  const rawStored = secretRow?.value?.trim() ?? '';

  if (rawStored) {
    let secret = '';
    try {
      secret = decrypt(rawStored).trim();
    } catch {
      throw new AppError(500, 'Configured webhook_secret could not be decrypted — re-save it in Settings');
    }
    if (!secret) {
      throw new AppError(500, 'Configured webhook_secret could not be decrypted — re-save it in Settings');
    }
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    if (!verifyWebhookSignature(rawBody, signatureHeader, secret)) {
      throw new AppError(401, 'Invalid or missing webhook HMAC-SHA256 signature');
    }
    return;
  }

  // When no webhook_secret is configured, strictly block proxied/tunneled requests AND non-loopback peers
  const hasProxyHeaders = Boolean(
    req.header('x-forwarded-for')
    || req.header('forwarded')
    || req.header('cf-connecting-ip')
    || req.header('x-real-ip'),
  );
  if (hasProxyHeaders) {
    throw new AppError(403, 'Configure webhook_secret in Settings before accepting proxied or tunneled webhooks');
  }

  const ip = req.ip ?? req.socket?.remoteAddress ?? '';
  const isLoopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!isLoopback) {
    throw new AppError(403, 'Configure webhook_secret in Settings before accepting external webhooks');
  }
}

function webhookAuthMiddleware(headerPicker: (req: Request) => string | undefined) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      enforceWebhookAuth(req, headerPicker(req));
      next();
    } catch (err) {
      next(err);
    }
  };
}

router.get('/webhooks/deliveries', (_req, res) => {
  res.json(listWebhookDeliveries());
});

router.post(
  '/webhooks/github',
  webhookAuthMiddleware((req) => req.header('x-hub-signature-256')),
  (req, res) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw new AppError(400, 'Invalid GitHub webhook JSON object payload');
    }
    const eventType = req.header('x-github-event') ?? 'issues';
    const deliveryId = req.header('x-github-delivery') ?? null;
    const result = handleGitHubWebhook({
      eventType,
      deliveryId,
      payload: req.body as GitHubIssueWebhookPayload,
    });
    res.status(result.pipelineId ? 201 : 200).json(result);
  },
);

const GenericWebhookSchema = z.object({
  name: z.string().trim().min(1).max(160),
  intent: z.string().trim().min(3).max(8000),
  source: z.string().max(60).optional(),
  eventType: z.string().max(80).optional(),
  externalRef: z.string().max(240).optional(),
  blueprintId: z.string().max(80).optional(),
  autoStart: z.boolean().optional(),
});

router.post(
  '/webhooks/trigger',
  webhookAuthMiddleware((req) => req.header('x-agentflow-signature') ?? req.header('x-hub-signature-256')),
  validate(GenericWebhookSchema),
  (req, res) => {
    const body = req.body as z.infer<typeof GenericWebhookSchema>;
    const deliveryId = req.header('x-agentflow-delivery') ?? null;
    const result = handleGenericWebhook({ ...body, deliveryId });
    res.status(201).json(result);
  },
);

// ─── AgentFlow 3.0: Durable Queue, Empirical Model Stats & Factory Eval Harness ───

router.get('/autonomy/queue/status', (_req, res) => {
  res.json(getDurableQueueStatus());
});

const RecoverQueueSchema = z.object({
  autoResume: z.boolean().optional(),
}).optional().default({});

router.post('/autonomy/queue/recover', validate(RecoverQueueSchema), async (req, res) => {
  const body = req.body as z.infer<typeof RecoverQueueSchema>;
  const report = await recoverDurableQueue({
    activeTaskIds: new Set(workerPool.getRunningTaskIds()),
    autoResume: body.autoResume,
    startupMode: false,
    resumePipeline: (pid) => startPipeline(pid),
  });
  res.json(report);
});

router.get('/autonomy/models/performance', (req, res) => {
  const rawDays = typeof req.query.days === 'string' ? Number.parseInt(req.query.days, 10) : 30;
  const days = Number.isFinite(rawDays) && rawDays > 0 && rawDays <= 365 ? rawDays : 30;
  res.json(getModelPerformanceStats(days));
});

router.get('/autonomy/evals/scorecard', (req, res) => {
  const rawDays = typeof req.query.days === 'string' ? Number.parseInt(req.query.days, 10) : 30;
  const days = Number.isFinite(rawDays) && rawDays > 0 && rawDays <= 365 ? rawDays : 30;
  res.json(getFactoryEvalScorecard(days));
});

router.post('/autonomy/evals/run', (req, res) => {
  const body = (req.body ?? {}) as { suiteName?: string };
  const suiteName = typeof body.suiteName === 'string' && body.suiteName.trim()
    ? body.suiteName.trim().slice(0, 80)
    : 'autonomy-v30-core';
  const result = runFactoryEvalSuite(suiteName);
  res.status(201).json(result);
});

// ─── Live LLM End-to-End Benchmarks ───

router.get('/autonomy/evals/benchmarks', (_req, res) => {
  res.json(listLiveBenchmarkScenarios());
});

const RunLiveBenchmarkSchema = z.object({
  scenarioId: z.string().trim().min(1).max(80),
  models: z.array(z.string().trim().min(1).max(80)).min(1).max(4),
  timeoutMs: z.number().int().min(15_000).max(300_000).optional(),
});

router.post('/autonomy/evals/benchmark', validate(RunLiveBenchmarkSchema), async (req, res, next) => {
  try {
    const body = req.body as z.infer<typeof RunLiveBenchmarkSchema>;
    const result = await runLiveBenchmarkSuite(body);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// ─── Remote Server Authentication & Token Rotation ───

router.get('/auth/status', (req, res) => {
  res.json(getRemoteAuthStatus(req));
});

const AuthLoginSchema = z.object({
  token: z.string().trim().min(1).max(512),
});

router.post('/auth/login', validate(AuthLoginSchema), (req, res) => {
  const clientKey = getLoginClientKey(req);
  checkLoginRateLimit(clientKey);
  const body = req.body as z.infer<typeof AuthLoginSchema>;
  const resolved = resolveActiveApiToken();
  if (!resolved.enabled) {
    res.json({ ok: true, authenticated: true });
    return;
  }
  if (!resolved.token || !verifyTokenConstantTime(body.token, resolved.token)) {
    recordLoginFailure(clientKey);
    throw new AppError(401, 'Invalid API token');
  }
  clearLoginFailures(clientKey);
  setAuthSessionCookie(req, res, body.token);
  res.json({ ok: true, authenticated: true });
});

router.post('/auth/logout', (_req, res) => {
  clearAuthSessionCookie(res);
  res.json({ ok: true });
});

router.post('/autonomy/auth/rotate-token', (req, res) => {
  const { token } = rotateRemoteApiToken();
  // Immediately authenticate the operator's current browser session with the new token
  setAuthSessionCookie(req, res, token);
  res.status(201).json({
    token,
    message: 'New API token generated and remote auth enabled. Copy it now — it will not be shown again.',
  });
});

router.post('/autonomy/auth/disable', (_req, res) => {
  const result = disableRemoteAuth();
  if (!result.disabled && result.envTokenActive) {
    throw new AppError(409, 'Remote auth is enforced by AGENTFLOW_API_TOKEN environment variable');
  }
  if (!result.disabled && result.boundNonLoopback) {
    throw new AppError(409, 'Cannot disable remote auth while server is bound to a non-loopback address');
  }
  res.json(result);
});

export default router;
