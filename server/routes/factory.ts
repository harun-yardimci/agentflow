import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { AppError } from '../middleware/error-handler.js';
import { getDb } from '../db/connection.js';
import {
  createBlueprint,
  deleteBlueprint,
  getBlueprint,
  listBlueprints,
} from '../services/blueprint-service.js';
import { bootstrapFactoryProject } from '../services/project-bootstrap-service.js';
import {
  freezePipelineContract,
  generateAutonomousPlan,
  generateClarificationQuestions,
  getLatestContract,
  inspectWorkspaceSnapshot,
  saveDraftContract,
  synthesizeTasksFromBlueprint,
} from '../services/spec-planner-service.js';
import { startPipeline } from '../engine/pipeline-runner.js';
import { deliverPullRequestWithVideo } from '../engine/delivery-video.js';
import { getDeployConfig, listDeployments, saveDeployConfig, startDeployment } from '../engine/deployer.js';
import { FOLLOW_UPS, getDeliveryWatch, setDeliveryFollowUp, trackDelivery } from '../engine/delivery-watcher.js';
import { createDeliveryPullRequest, runStageMergeTrain } from '../engine/merge-train.js';
import {
  handleDirectorDirective,
  listBlackboard,
  upsertBlackboardEntry,
} from '../engine/director-service.js';
import {
  getPreviewStatus,
  startPreviewServer,
  stopPreviewServer,
} from '../engine/preview-manager.js';
import { generateRepoMap } from '../services/repo-map-service.js';
import { listReplanHistory, runWaveDynamicReplan } from '../engine/dynamic-replanner.js';
import { serializeOverlappingTasks } from '../engine/scope-guard.js';
import { syncPrFeedbackViaGh } from '../services/pr-feedback-service.js';
import {
  ensureCiWorkflow,
  getGitHubDeliveryStatus,
  provisionGitHubRepository,
} from '../services/github-delivery-service.js';

const router = Router();
const getParam = (value: string | string[]): string =>
  Array.isArray(value) ? value[0] ?? '' : value;

const BootstrapSchema = z.object({
  name: z.string().min(1).max(160),
  intent: z.string().min(3).max(8000),
  blueprintId: z.string().min(1).default('bp_fullstack_saas'),
  createNew: z.boolean().default(true),
  parentDir: z.string().max(500).optional(),
  workingDir: z.string().max(500).optional(),
  slug: z.string().max(80).optional(),
  autonomyMode: z.enum(['autopilot', 'gates_only', 'supervised']).optional(),
  budgetCapUsd: z.number().positive().max(100_000).nullable().optional(),
  rules: z.string().max(10_000).optional(),
  synthesizeTasks: z.boolean().default(true),
  autoStart: z.boolean().default(false),
  extraCommandGates: z.array(z.object({
    name: z.string().min(1).max(120),
    command: z.string().min(1).max(1000),
    stageIndex: z.number().int().min(0).nullable().optional(),
  })).optional(),
});

const CreateBlueprintSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(1000).default(''),
  category: z.string().max(60).default('custom'),
  autonomyMode: z.enum(['autopilot', 'gates_only', 'supervised']).default('autopilot'),
  defaultBudgetUsd: z.number().positive().max(100_000).nullable().optional(),
  config: z.object({
    stages: z.array(z.object({
      name: z.string().min(1),
      color: z.string().default('#FF8A00'),
      maxParallel: z.number().int().min(0).default(2),
    })),
    enabledAgents: z.array(z.string()),
    defaultGates: z.array(z.object({
      name: z.string().min(1),
      gateType: z.enum(['command', 'git_clean_commit', 'artifact_exists', 'http_health', 'browser_qa', 'ai_review']),
      command: z.string().default(''),
      stageIndex: z.number().int().min(0).nullable().default(null),
      required: z.boolean().default(true),
      timeoutMs: z.number().int().positive().default(120_000),
    }).refine(
      (gate) => gate.command.trim() || !['command', 'artifact_exists'].includes(gate.gateType),
      { path: ['command'], message: 'This gate type needs a command or file path' },
    )).default([]),
    defaultRules: z.string().default(''),
    previewCommand: z.string().optional(),
    taskTemplates: z.array(z.object({
      name: z.string().min(1),
      agentId: z.string().min(1),
      stage: z.number().int().min(0),
      dependsOnIndices: z.array(z.number().int().min(0)).default([]),
      ownedPaths: z.array(z.string()).default([]),
      promptTemplate: z.string(),
      tags: z.array(z.string()).default([]),
    })).default([]),
  }),
});

const ContractPayloadSchema = z.object({
  specMarkdown: z.string().optional(),
  acceptanceCriteria: z.array(z.string()).optional(),
  clarifications: z.array(z.object({
    id: z.string(),
    question: z.string(),
    options: z.array(z.string()),
    answer: z.string().optional(),
  })).optional(),
});

// ─── Blueprints ───

router.get('/blueprints', (_req, res) => {
  res.json(listBlueprints());
});

router.get('/blueprints/:id', (req, res) => {
  res.json(getBlueprint(getParam(req.params.id)));
});

router.post('/blueprints', validate(CreateBlueprintSchema), (req, res) => {
  const created = createBlueprint(req.body as z.infer<typeof CreateBlueprintSchema>);
  res.status(201).json(created);
});

router.delete('/blueprints/:id', (req, res) => {
  res.json(deleteBlueprint(getParam(req.params.id)));
});

// ─── Zero-to-One Project Factory Bootstrap ───

router.post('/factory/bootstrap', validate(BootstrapSchema), (req, res) => {
  const body = req.body as z.infer<typeof BootstrapSchema>;
  const result = bootstrapFactoryProject(body);

  let runResult: { started: string[]; pending: string[]; blocked?: string } | null = null;
  if (body.autoStart && body.synthesizeTasks) {
    runResult = startPipeline(result.pipeline.id);
  }

  res.status(201).json({
    ...result,
    runResult,
  });
});

const ClarifySchema = z.object({
  intent: z.string().trim().min(1).max(10_000),
  blueprintId: z.string().max(120).nullable().optional(),
});

const SynthesizePlanSchema = z.object({
  intent: z.string().max(20_000).optional(),
  autoStart: z.boolean().optional(),
}).optional().default({});

const MergeTrainSchema = z.object({
  stage: z.number().int().min(0).max(100).optional(),
}).optional().default({});

const DeliverPrSchema = z.object({
  title: z.string().max(300).optional(),
  body: z.string().max(50_000).optional(),
  draft: z.boolean().optional(),
  includeVideo: z.boolean().default(false),
  followUp: z.enum(FOLLOW_UPS).optional(),
}).optional().default({ includeVideo: false });

const DeliveryFollowUpSchema = z.object({ followUp: z.enum(FOLLOW_UPS) });

const DeployConfigSchema = z.object({
  command: z.string().trim().min(1).max(2_000),
  healthUrl: z.url({ protocol: /^https?$/ }).max(2_000),
  healthText: z.string().trim().max(300).default(''),
  autoDeploy: z.boolean().default(false),
});

const DirectiveSchema = z.object({
  directive: z.string().trim().min(1).max(10_000),
  autoStart: z.boolean().optional(),
});

const BlackboardEntrySchema = z.object({
  key: z.string().trim().min(1).max(200),
  value: z.string().max(100_000).default(''),
  category: z.string().max(80).optional(),
  taskId: z.string().max(120).nullable().optional(),
  agentId: z.string().max(120).nullable().optional(),
});

const PreviewStartSchema = z.object({
  command: z.string().max(500).optional(),
}).optional().default({});

// ─── Clarify, Repo Snapshot & Spec Contract Freeze ───

router.post('/factory/clarify', validate(ClarifySchema), (req, res) => {
  const body = req.body as z.infer<typeof ClarifySchema>;
  const questions = generateClarificationQuestions(body.intent, body.blueprintId);
  res.json({ questions });
});

router.get('/factory/:pid/snapshot', (req, res) => {
  const pid = getParam(req.params.pid);
  const db = getDb();
  const row = db.prepare('SELECT working_dir FROM pipelines WHERE id = ?').get(pid) as { working_dir: string } | undefined;
  if (!row) throw new AppError(404, 'Pipeline not found');
  res.json(inspectWorkspaceSnapshot(row.working_dir));
});

router.get('/factory/:pid/contract', (req, res) => {
  const pid = getParam(req.params.pid);
  const db = getDb();
  const exists = db.prepare('SELECT id FROM pipelines WHERE id = ?').get(pid);
  if (!exists) throw new AppError(404, 'Pipeline not found');
  res.json(getLatestContract(pid));
});

router.put('/factory/:pid/contract', validate(ContractPayloadSchema), (req, res) => {
  const pid = getParam(req.params.pid);
  const db = getDb();
  const exists = db.prepare('SELECT id FROM pipelines WHERE id = ?').get(pid);
  if (!exists) throw new AppError(404, 'Pipeline not found');

  const body = req.body as z.infer<typeof ContractPayloadSchema>;
  const saved = saveDraftContract({
    pipelineId: pid,
    specMarkdown: body.specMarkdown ?? '',
    acceptanceCriteria: body.acceptanceCriteria,
    clarifications: body.clarifications,
  });
  res.json(saved);
});

router.post('/factory/:pid/contract/freeze', validate(ContractPayloadSchema), (req, res) => {
  const pid = getParam(req.params.pid);
  const body = req.body as z.infer<typeof ContractPayloadSchema>;
  const frozen = freezePipelineContract({
    pipelineId: pid,
    specMarkdown: body.specMarkdown,
    acceptanceCriteria: body.acceptanceCriteria,
    clarifications: body.clarifications,
  });
  res.json(frozen);
});

const AiPlanSchema = z.object({
  intent: z.string().max(8000).optional(),
  model: z.string().max(120).optional(),
  replaceExistingTasks: z.boolean().optional(),
  freezeSpec: z.boolean().optional(),
  autoStart: z.boolean().optional(),
}).optional().default({});

router.post('/factory/:pid/ai-plan', validate(AiPlanSchema), async (req, res, next) => {
  try {
    const pid = getParam(req.params.pid);
    const body = req.body as z.infer<typeof AiPlanSchema>;
    const result = await generateAutonomousPlan({
      pipelineId: pid,
      intent: body.intent,
      model: body.model,
      replaceExistingTasks: body.replaceExistingTasks,
      freezeSpec: body.freezeSpec,
    });
    let runResult: { started: string[]; pending: string[]; blocked?: string } | null = null;
    if (body.autoStart) {
      runResult = startPipeline(pid);
    }
    res.status(201).json({ ...result, runResult });
  } catch (err) {
    next(err);
  }
});

router.post('/factory/:pid/synthesize-plan', validate(SynthesizePlanSchema), (req, res) => {
  const pid = getParam(req.params.pid);
  const body = req.body as z.infer<typeof SynthesizePlanSchema>;
  const result = synthesizeTasksFromBlueprint(pid, body.intent);
  let runResult: { started: string[]; pending: string[]; blocked?: string } | null = null;
  if (body.autoStart) {
    runResult = startPipeline(pid);
  }
  res.status(201).json({ ...result, runResult });
});

// ─── Stage Auto-Merge Train & Automated Delivery ───

router.post('/factory/:pid/merge-train', validate(MergeTrainSchema), (req, res) => {
  const pid = getParam(req.params.pid);
  const body = req.body as z.infer<typeof MergeTrainSchema>;
  res.json(runStageMergeTrain(pid, body.stage));
});

router.post('/factory/:pid/deliver', validate(DeliverPrSchema), async (req, res, next) => {
  try {
    const pid = getParam(req.params.pid);
    const { includeVideo, followUp, ...options } = req.body as z.infer<typeof DeliverPrSchema>;
    const pr = includeVideo ? await deliverPullRequestWithVideo(pid, options) : createDeliveryPullRequest(pid, options);
    res.json({ ...pr, delivery: trackDelivery(pid, pr.prUrl, followUp) });
  } catch (err) {
    next(err);
  }
});

router.get('/factory/:pid/delivery', (req, res) => {
  res.json(getDeliveryWatch(getParam(req.params.pid)));
});

router.put('/factory/:pid/delivery', validate(DeliveryFollowUpSchema), (req, res) => {
  const { followUp } = req.body as z.infer<typeof DeliveryFollowUpSchema>;
  res.json(setDeliveryFollowUp(getParam(req.params.pid), followUp));
});

router.get('/factory/:pid/deployments', (req, res) => {
  const pid = getParam(req.params.pid);
  res.json({ config: getDeployConfig(pid), deployments: listDeployments(pid) });
});

router.put('/factory/:pid/deploy-config', validate(DeployConfigSchema), (req, res) => {
  res.json(saveDeployConfig(getParam(req.params.pid), req.body as z.infer<typeof DeployConfigSchema>));
});

router.post('/factory/:pid/deployments', (req, res) => {
  res.status(202).json(startDeployment(getParam(req.params.pid)).deployment);
});

// ─── Director Live Directives & Shared Blackboard ───

router.post('/factory/:pid/directive', validate(DirectiveSchema), (req, res) => {
  const pid = getParam(req.params.pid);
  const body = req.body as z.infer<typeof DirectiveSchema>;
  res.json(handleDirectorDirective(pid, body.directive, { autoStart: body.autoStart }));
});

router.get('/factory/:pid/blackboard', (req, res) => {
  const pid = getParam(req.params.pid);
  const category = typeof req.query.category === 'string' ? req.query.category : undefined;
  res.json(listBlackboard(pid, category));
});

router.post('/factory/:pid/blackboard', validate(BlackboardEntrySchema), (req, res) => {
  const pid = getParam(req.params.pid);
  const body = req.body as z.infer<typeof BlackboardEntrySchema>;
  const entry = upsertBlackboardEntry({
    pipelineId: pid,
    key: body.key,
    value: body.value,
    category: body.category,
    taskId: body.taskId ?? null,
    agentId: body.agentId ?? null,
  });
  res.status(201).json(entry);
});

// ─── Live App Preview Manager ───

router.get('/factory/:pid/preview', (req, res) => {
  const pid = getParam(req.params.pid);
  res.json(getPreviewStatus(pid));
});

router.post('/factory/:pid/preview/start', validate(PreviewStartSchema), async (req, res, next) => {
  try {
    const pid = getParam(req.params.pid);
    const body = req.body as z.infer<typeof PreviewStartSchema>;
    const session = await startPreviewServer(pid, body.command);
    res.json(session);
  } catch (err) {
    next(err);
  }
});

router.post('/factory/:pid/preview/stop', (req, res) => {
  const pid = getParam(req.params.pid);
  res.json(stopPreviewServer(pid));
});

// ─── AgentFlow 3.0: AST Repo-Map, Dynamic Wave Re-Planner, Conflict Scheduler & PR Sync ───

router.get('/factory/:pid/repo-map', (req, res) => {
  const pid = getParam(req.params.pid);
  const db = getDb();
  const row = db.prepare('SELECT working_dir FROM pipelines WHERE id = ?').get(pid) as { working_dir: string } | undefined;
  if (!row) throw new AppError(404, 'Pipeline not found');
  const forceRefresh = req.query.refresh === 'true';
  const writeFile = req.query.write === 'true';
  res.json(generateRepoMap(row.working_dir, { forceRefresh, writeFile }));
});

const ReplanSchema = z.object({
  completedStage: z.number().int().min(0).max(50).optional(),
  force: z.boolean().optional(),
  skipLlm: z.boolean().optional(),
}).optional().default({});

router.get('/factory/:pid/replan/history', (req, res) => {
  const pid = getParam(req.params.pid);
  const db = getDb();
  const exists = db.prepare('SELECT id FROM pipelines WHERE id = ?').get(pid);
  if (!exists) throw new AppError(404, 'Pipeline not found');
  res.json(listReplanHistory(pid));
});

router.post('/factory/:pid/replan', validate(ReplanSchema), async (req, res, next) => {
  try {
    const pid = getParam(req.params.pid);
    const body = req.body as z.infer<typeof ReplanSchema>;
    const db = getDb();
    let stageIdx = body.completedStage;
    if (stageIdx === undefined) {
      // Choose the stage immediately preceding the earliest remaining queued wave so downstream tasks are targeted
      const queuedRow = db
        .prepare("SELECT MIN(stage) AS min_q FROM tasks WHERE pipeline_id = ? AND status = 'queued' AND archived_at IS NULL")
        .get(pid) as { min_q: number | null };
      if (queuedRow && queuedRow.min_q !== null && queuedRow.min_q > 0) {
        stageIdx = queuedRow.min_q - 1;
      } else {
        const row = db
          .prepare("SELECT COALESCE(MAX(stage), 0) AS s FROM tasks WHERE pipeline_id = ? AND status = 'completed' AND archived_at IS NULL")
          .get(pid) as { s: number };
        stageIdx = row?.s ?? 0;
      }
    }
    const result = await runWaveDynamicReplan({
      pipelineId: pid,
      completedStage: stageIdx,
      force: body.force ?? true,
      skipLlm: body.skipLlm,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/factory/:pid/serialize-scope', (req, res) => {
  const pid = getParam(req.params.pid);
  const db = getDb();
  const exists = db.prepare('SELECT id FROM pipelines WHERE id = ?').get(pid);
  if (!exists) throw new AppError(404, 'Pipeline not found');
  const edges = serializeOverlappingTasks(pid);
  res.json({ pipelineId: pid, serializedCount: edges.length, edges });
});

const SyncPrFeedbackSchema = z.object({
  autoStart: z.boolean().optional(),
}).optional().default({});

router.post('/factory/:pid/sync-pr-feedback', validate(SyncPrFeedbackSchema), async (req, res, next) => {
  try {
    const pid = getParam(req.params.pid);
    const body = req.body as z.infer<typeof SyncPrFeedbackSchema>;
    res.json(await syncPrFeedbackViaGh(pid, { autoStart: body.autoStart }));
  } catch (err) {
    next(err);
  }
});

// ─── Zero-to-Deploy GitHub Repo Provisioning & CI Workflow ───

router.get('/factory/:pid/github/status', async (req, res, next) => {
  try {
    res.json(await getGitHubDeliveryStatus(getParam(req.params.pid)));
  } catch (err) {
    next(err);
  }
});

const CreateGitHubRepoSchema = z.object({
  repoName: z.string().trim().max(140).optional(),
  visibility: z.enum(['private', 'public']).optional(),
  ensureCi: z.boolean().optional(),
  pushInitial: z.boolean().optional(),
}).optional().default({});

router.post('/factory/:pid/github/create-repo', validate(CreateGitHubRepoSchema), async (req, res, next) => {
  try {
    const pid = getParam(req.params.pid);
    const body = req.body as z.infer<typeof CreateGitHubRepoSchema>;
    res.status(201).json(await provisionGitHubRepository(pid, body));
  } catch (err) {
    next(err);
  }
});

router.post('/factory/:pid/github/ci-workflow', (req, res) => {
  const pid = getParam(req.params.pid);
  const db = getDb();
  const row = db
    .prepare('SELECT working_dir, blueprint_id, git_branch FROM pipelines WHERE id = ?')
    .get(pid) as { working_dir: string; blueprint_id: string | null; git_branch: string | null } | undefined;
  if (!row) throw new AppError(404, 'Pipeline not found');
  const overwrite = (req.body as { overwrite?: boolean } | undefined)?.overwrite === true;
  res.status(201).json(
    ensureCiWorkflow(row.working_dir, row.blueprint_id ?? undefined, overwrite, row.git_branch ?? undefined),
  );
});

export default router;
