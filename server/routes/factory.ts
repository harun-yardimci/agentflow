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
      gateType: z.enum(['command', 'git_clean_commit', 'artifact_exists', 'http_health', 'browser_qa']),
      command: z.string().default(''),
      stageIndex: z.number().int().min(0).nullable().default(null),
      required: z.boolean().default(true),
      timeoutMs: z.number().int().positive().default(120_000),
    })).default([]),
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
}).optional().default({});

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

router.post('/factory/:pid/deliver', validate(DeliverPrSchema), (req, res) => {
  const pid = getParam(req.params.pid);
  const body = req.body as z.infer<typeof DeliverPrSchema>;
  res.json(createDeliveryPullRequest(pid, body));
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

export default router;
