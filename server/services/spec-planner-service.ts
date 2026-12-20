import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { getProviderKey } from '../lib/provider-utils.js';
import { serializeOverlappingTasks } from '../engine/scope-guard.js';
import { parseCliOutput } from '../executor/output-parser.js';
import { createExecutor } from '../executor/index.js';
import { createVerificationGate, listPipelineGates, type GateType } from '../engine/verification-runner.js';
import { getBlueprint } from './blueprint-service.js';
import { getPipeline } from './pipeline-service.js';

export interface ClarificationQuestion {
  id: string;
  question: string;
  options: string[];
  answer?: string;
}

export interface PipelineContract {
  id: string;
  pipelineId: string;
  version: number;
  status: 'draft' | 'frozen';
  specMarkdown: string;
  acceptanceCriteria: string[];
  clarifications: ClarificationQuestion[];
  createdAt: string;
  frozenAt: string | null;
}

export interface WorkspaceSnapshot {
  exists: boolean;
  topLevelEntries: string[];
  packageName: string | null;
  scripts: Record<string, string>;
  recentCommits: string[];
}

interface ContractRow {
  id: string;
  pipeline_id: string;
  version: number;
  status: string;
  spec_markdown: string;
  acceptance_json: string;
  clarifications_json: string;
  created_at: string;
  frozen_at: string | null;
}

function toContract(row: ContractRow): PipelineContract {
  let acceptanceCriteria: string[] = [];
  let clarifications: ClarificationQuestion[] = [];
  try {
    const parsed = JSON.parse(row.acceptance_json) as unknown;
    if (Array.isArray(parsed)) {
      acceptanceCriteria = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch { /* ignore */ }
  try {
    const parsed = JSON.parse(row.clarifications_json) as unknown;
    if (Array.isArray(parsed)) {
      clarifications = parsed as ClarificationQuestion[];
    }
  } catch { /* ignore */ }

  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    version: row.version,
    status: row.status === 'frozen' ? 'frozen' : 'draft',
    specMarkdown: row.spec_markdown,
    acceptanceCriteria,
    clarifications,
    createdAt: row.created_at,
    frozenAt: row.frozen_at ?? null,
  };
}

/** Inspect local repo files, package.json scripts, and recent git history so planners are repo-aware. */
export function inspectWorkspaceSnapshot(workingDir: string): WorkspaceSnapshot {
  if (!workingDir || !existsSync(workingDir)) {
    return { exists: false, topLevelEntries: [], packageName: null, scripts: {}, recentCommits: [] };
  }

  let topLevelEntries: string[] = [];
  try {
    topLevelEntries = readdirSync(workingDir)
      .filter((name) => !name.startsWith('.') && name !== 'node_modules')
      .slice(0, 40);
  } catch { /* ignore */ }

  let packageName: string | null = null;
  let scripts: Record<string, string> = {};
  const pkgPath = join(workingDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
        name?: unknown;
        scripts?: unknown;
      };
      if (typeof pkg.name === 'string') packageName = pkg.name;
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        scripts = Object.fromEntries(
          Object.entries(pkg.scripts as Record<string, unknown>)
            .filter(([, v]) => typeof v === 'string')
            .map(([k, v]) => [k, v as string]),
        );
      }
    } catch { /* ignore */ }
  }

  let recentCommits: string[] = [];
  try {
    const out = execFileSync('git', ['log', '-n', '5', '--oneline'], {
      cwd: workingDir,
      stdio: 'pipe',
    }).toString().trim();
    if (out) recentCommits = out.split('\n').filter(Boolean);
  } catch { /* not a git repo or no commits yet */ }

  return { exists: true, topLevelEntries, packageName, scripts, recentCommits };
}

/** Generate up to 3 high-impact clarifying questions when an intent leaves key architectural choices open. */
export function generateClarificationQuestions(intent: string, blueprintId?: string | null): ClarificationQuestion[] {
  const lower = intent.toLowerCase();
  const questions: ClarificationQuestion[] = [];

  if (!/\b(sqlite|postgres|postgresql|mysql|mongo|supabase|firebase|local|memory)\b/i.test(lower) && blueprintId !== 'bp_cli_tool') {
    questions.push({
      id: 'q_storage',
      question: 'Veri kalıcılığı için hangi katmanı tercih edersin?',
      options: ['SQLite (sıfır kurulum, lokal)', 'PostgreSQL / Drizzle', 'In-memory / JSON (prototip)'],
    });
  }

  if (!/\b(auth|oauth|jwt|login|clerk|firebase|anonymous|no auth|public)\b/i.test(lower) && blueprintId === 'bp_fullstack_saas') {
    questions.push({
      id: 'q_auth',
      question: 'Kullanıcı kimlik doğrulaması gerekli mi?',
      options: ['Email + Session / JWT Auth', 'OAuth (Google / GitHub)', 'Auth gerekmiyor (tek kullanıcı / açık)'],
    });
  }

  if (!/\b(test|vitest|jest|playwright|cypress|e2e)\b/i.test(lower)) {
    questions.push({
      id: 'q_verify',
      question: 'Otonom doğrulama kapısı (Verification Gate) seviyesi ne olsun?',
      options: ['Typecheck + Unit Tests + Build', 'Tam E2E (Playwright dahil)', 'Sadece Build + Clean Git Commit'],
    });
  }

  return questions.slice(0, 3);
}

export function getLatestContract(pipelineId: string): PipelineContract | null {
  const db = getDb();
  const row = db.prepare(
    'SELECT * FROM pipeline_contracts WHERE pipeline_id = ? ORDER BY version DESC LIMIT 1',
  ).get(pipelineId) as ContractRow | undefined;
  return row ? toContract(row) : null;
}

export function saveDraftContract(input: {
  pipelineId: string;
  specMarkdown: string;
  acceptanceCriteria?: string[];
  clarifications?: ClarificationQuestion[];
}): PipelineContract {
  const db = getDb();
  return db.transaction(() => {
    const existing = db.prepare(
      "SELECT * FROM pipeline_contracts WHERE pipeline_id = ? AND status = 'draft' ORDER BY version DESC LIMIT 1",
    ).get(input.pipelineId) as ContractRow | undefined;

    if (existing) {
      db.prepare(`
        UPDATE pipeline_contracts
        SET spec_markdown = ?,
            acceptance_json = COALESCE(?, acceptance_json),
            clarifications_json = COALESCE(?, clarifications_json)
        WHERE id = ?
      `).run(
        input.specMarkdown,
        input.acceptanceCriteria ? JSON.stringify(input.acceptanceCriteria) : null,
        input.clarifications ? JSON.stringify(input.clarifications) : null,
        existing.id,
      );
      const updated = db.prepare('SELECT * FROM pipeline_contracts WHERE id = ?').get(existing.id) as ContractRow;
      return toContract(updated);
    }

    const maxRow = db.prepare(
      'SELECT COALESCE(MAX(version), 0) AS mx FROM pipeline_contracts WHERE pipeline_id = ?',
    ).get(input.pipelineId) as { mx: number };

    const id = `ctr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const version = (maxRow.mx ?? 0) + 1;
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO pipeline_contracts (
        id, pipeline_id, version, status, spec_markdown,
        acceptance_json, clarifications_json, created_at
      ) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)
    `).run(
      id,
      input.pipelineId,
      version,
      input.specMarkdown,
      JSON.stringify(input.acceptanceCriteria ?? []),
      JSON.stringify(input.clarifications ?? []),
      now,
    );

    const row = db.prepare('SELECT * FROM pipeline_contracts WHERE id = ?').get(id) as ContractRow;
    return toContract(row);
  })();
}

/**
 * Freeze the pipeline specification:
 * - Saves clarifications & acceptance criteria into the locked contract
 * - Writes `.agentflow/SPEC.md` into the pipeline's workingDir (if directory exists)
 * - Publishes the contract to `blackboard_entries` so all parallel agents read the exact same source of truth
 */
export function freezePipelineContract(input: {
  pipelineId: string;
  specMarkdown?: string;
  acceptanceCriteria?: string[];
  clarifications?: ClarificationQuestion[];
}): PipelineContract {
  const db = getDb();
  const pipeline = db.prepare('SELECT id, name, working_dir, description FROM pipelines WHERE id = ?')
    .get(input.pipelineId) as { id: string; name: string; working_dir: string; description: string } | undefined;
  if (!pipeline) throw new AppError(404, 'Pipeline not found');

  const current = getLatestContract(input.pipelineId);
  const clarifications = input.clarifications ?? current?.clarifications ?? [];
  const acceptanceCriteria = input.acceptanceCriteria ?? current?.acceptanceCriteria ?? [];

  let specMarkdown = input.specMarkdown?.trim() || current?.specMarkdown?.trim() || `# ${pipeline.name}\n\n${pipeline.description}`;

  // Append answered clarifications if present and not already rendered
  const answered = clarifications.filter((q) => q.answer?.trim());
  if (answered.length > 0 && !specMarkdown.includes('## Clarified Decisions')) {
    const decisionBlock = [
      '',
      '## Clarified Decisions',
      ...answered.map((q) => `- **${q.question}**: ${q.answer!.trim()}`),
    ].join('\n');
    specMarkdown = `${specMarkdown}\n${decisionBlock}`;
  }

  if (acceptanceCriteria.length > 0 && !specMarkdown.includes('## Acceptance Criteria')) {
    const acBlock = [
      '',
      '## Acceptance Criteria',
      ...acceptanceCriteria.map((c, idx) => `- [ ] AC-${String(idx + 1).padStart(2, '0')}: ${c}`),
    ].join('\n');
    specMarkdown = `${specMarkdown}\n${acBlock}`;
  }

  const draft = saveDraftContract({
    pipelineId: input.pipelineId,
    specMarkdown,
    acceptanceCriteria,
    clarifications,
  });

  const frozenAt = new Date().toISOString();
  db.prepare("UPDATE pipeline_contracts SET status = 'frozen', frozen_at = ? WHERE id = ?")
    .run(frozenAt, draft.id);

  // Materialize `.agentflow/SPEC.md` into workspace
  if (pipeline.working_dir && existsSync(pipeline.working_dir)) {
    try {
      const afDir = join(pipeline.working_dir, '.agentflow');
      mkdirSync(afDir, { recursive: true });
      writeFileSync(join(afDir, 'SPEC.md'), specMarkdown + '\n', 'utf-8');
    } catch {
      // Non-fatal if working_dir is read-only
    }
  }

  // Publish to shared factory blackboard
  db.prepare(`
    INSERT INTO blackboard_entries (id, pipeline_id, category, key, value, created_at, updated_at)
    VALUES (?, ?, 'contract', ?, ?, ?, ?)
    ON CONFLICT(pipeline_id, category, key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).run(
    `bb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    input.pipelineId,
    `spec_v${draft.version}`,
    specMarkdown.slice(0, 6000),
    frozenAt,
    frozenAt,
  );

  db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
    .run(input.pipelineId, logTimestamp(), 'success', `Specification contract v${draft.version} frozen`);

  const updated = db.prepare('SELECT * FROM pipeline_contracts WHERE id = ?').get(draft.id) as ContractRow;
  return toContract(updated);
}

/**
 * Synthesize an autonomous DAG of tasks from the pipeline's blueprint + frozen spec,
 * wiring dependencies, stage_id, owned_paths_json, and approval policy based on autonomy_mode.
 */
export function synthesizeTasksFromBlueprint(pipelineId: string, intentOverride?: string) {
  const db = getDb();
  const pipeline = db.prepare(
    'SELECT id, name, description, blueprint_id, autonomy_mode, working_dir FROM pipelines WHERE id = ?',
  ).get(pipelineId) as {
    id: string;
    name: string;
    description: string;
    blueprint_id: string | null;
    autonomy_mode: string;
    working_dir: string;
  } | undefined;
  if (!pipeline) throw new AppError(404, 'Pipeline not found');

  const blueprint = getBlueprint(pipeline.blueprint_id || 'bp_fullstack_saas');
  const stages = db.prepare(
    'SELECT id, sort_order FROM pipeline_stages WHERE pipeline_id = ? ORDER BY sort_order ASC',
  ).all(pipelineId) as Array<{ id: string; sort_order: number }>;

  const agentModels = new Map<string, string>();
  const agentRows = db.prepare('SELECT id, default_model FROM agents').all() as Array<{ id: string; default_model: string }>;
  for (const a of agentRows) {
    agentModels.set(a.id, a.default_model);
  }

  const intent = (intentOverride || pipeline.description || pipeline.name).trim();
  const snapshot = inspectWorkspaceSnapshot(pipeline.working_dir);
  const snapshotHint = snapshot.topLevelEntries.length > 0
    ? `\nWorkspace snapshot: [${snapshot.topLevelEntries.slice(0, 15).join(', ')}]`
    : '';

  const approvalDefault = pipeline.autonomy_mode === 'supervised' ? 'manual' : 'auto';
  const createdIds: string[] = [];

  const insertTask = db.prepare(`
    INSERT INTO tasks (
      id, pipeline_id, name, agent_id, model, approval, status,
      stage, stage_id, input, original_input, current_input,
      sort_order, timeout_ms, task_type, owned_paths_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, 1800000, 'planned', ?, ?)
  `);
  const insertDep = db.prepare('INSERT INTO task_deps (task_id, depends_on_task_id) VALUES (?, ?)');

  const maxSortRow = db.prepare(
    'SELECT COALESCE(MAX(sort_order), -1) AS mx FROM tasks WHERE pipeline_id = ?',
  ).get(pipelineId) as { mx: number };
  let nextSort = (maxSortRow.mx ?? -1) + 1;

  db.transaction(() => {
    for (let i = 0; i < blueprint.config.taskTemplates.length; i++) {
      const tpl = blueprint.config.taskTemplates[i]!;
      const taskId = `t_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`;
      const stageRow = stages[tpl.stage] ?? stages[stages.length - 1];
      const model = agentModels.get(tpl.agentId) ?? 'claude:sonnet';
      const prompt = tpl.promptTemplate.replace(/\{\{intent\}\}/g, intent) + snapshotHint;

      // In gates_only mode, final stage requires human approval; earlier stages auto-run
      const isFinalStage = tpl.stage === blueprint.config.stages.length - 1;
      const approval = pipeline.autonomy_mode === 'gates_only' && isFinalStage
        ? 'manual'
        : approvalDefault;

      insertTask.run(
        taskId,
        pipelineId,
        tpl.name,
        tpl.agentId,
        model,
        approval,
        tpl.stage,
        stageRow?.id ?? null,
        prompt,
        prompt,
        prompt,
        nextSort++,
        JSON.stringify(tpl.ownedPaths),
        logTimestamp(),
      );
      createdIds.push(taskId);
    }

    for (let i = 0; i < blueprint.config.taskTemplates.length; i++) {
      const tpl = blueprint.config.taskTemplates[i]!;
      const taskId = createdIds[i]!;
      for (const depIdx of tpl.dependsOnIndices) {
        const depId = createdIds[depIdx];
        if (depId) {
          insertDep.run(taskId, depId);
        }
      }
    }

    db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
      .run(pipelineId, logTimestamp(), 'info', `Synthesized ${createdIds.length} autonomous tasks from blueprint '${blueprint.name}'`);
  })();

  return {
    createdIds,
    pipeline: getPipeline(pipelineId),
  };
}

export interface PlannedGateProposal {
  name: string;
  gateType: GateType;
  command: string;
  stageIndex: number | null;
  required: boolean;
}

export interface PlannedTaskProposal {
  name: string;
  agentId: string;
  stage: number;
  dependsOnIndices: number[];
  ownedPaths: string[];
  prompt: string;
  tags: string[];
}

export interface AutonomousPlanPayload {
  specMarkdown: string;
  acceptanceCriteria: string[];
  clarifications: ClarificationQuestion[];
  gates: PlannedGateProposal[];
  tasks: PlannedTaskProposal[];
}

const VALID_GATE_TYPES = new Set<GateType>([
  'command',
  'git_clean_commit',
  'artifact_exists',
  'http_health',
  'browser_qa',
]);

/** Inspect package.json scripts to recommend concrete, runnable verification gates. */
export function detectRecommendedGatesFromSnapshot(snapshot: WorkspaceSnapshot): PlannedGateProposal[] {
  const proposals: PlannedGateProposal[] = [];
  const scripts = snapshot.scripts;

  if (scripts.typecheck) {
    proposals.push({
      name: 'TypeScript Check',
      gateType: 'command',
      command: 'npm run typecheck',
      stageIndex: null,
      required: true,
    });
  }
  if (scripts.lint) {
    proposals.push({
      name: 'Lint Check',
      gateType: 'command',
      command: 'npm run lint',
      stageIndex: null,
      required: true,
    });
  }
  if (scripts.test) {
    proposals.push({
      name: 'Automated Tests',
      gateType: 'command',
      command: 'npm test',
      stageIndex: null,
      required: true,
    });
  }
  if (scripts.build) {
    proposals.push({
      name: 'Production Build',
      gateType: 'command',
      command: 'npm run build',
      stageIndex: null,
      required: true,
    });
  }

  return proposals;
}

/** Extract and validate JSON output returned by the Architect planner LLM. */
export function parseAutonomousPlanJson(raw: string): AutonomousPlanPayload {
  const output = parseCliOutput(raw);
  if (output.isError) throw new Error('Architect CLI reported an error');
  let jsonStr = output.content.trim();
  const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) {
    jsonStr = fenceMatch[1]!.trim();
  }
  const firstBrace = jsonStr.indexOf('{');
  const lastBrace = jsonStr.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    jsonStr = jsonStr.slice(firstBrace, lastBrace + 1);
  }

  const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
  const specMarkdown = typeof parsed.specMarkdown === 'string' ? parsed.specMarkdown.trim() : '';
  const acceptanceCriteria = Array.isArray(parsed.acceptanceCriteria)
    ? parsed.acceptanceCriteria.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  const clarifications: ClarificationQuestion[] = [];
  if (Array.isArray(parsed.clarifications)) {
    for (let i = 0; i < parsed.clarifications.length; i++) {
      const item = parsed.clarifications[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const question = typeof rec.question === 'string' ? rec.question.trim() : '';
      const options = Array.isArray(rec.options)
        ? rec.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
        : [];
      if (question && options.length > 0) {
        clarifications.push({
          id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `q_ai_${i + 1}`,
          question,
          options: options.slice(0, 4),
        });
      }
    }
  }

  const gates: PlannedGateProposal[] = [];
  if (Array.isArray(parsed.gates)) {
    for (const item of parsed.gates) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      const gateTypeRaw = typeof rec.gateType === 'string' ? rec.gateType : 'command';
      const gateType: GateType = VALID_GATE_TYPES.has(gateTypeRaw as GateType)
        ? (gateTypeRaw as GateType)
        : 'command';
      const command = typeof rec.command === 'string' ? rec.command.trim() : '';
      if (!name) continue;
      if (gateType !== 'git_clean_commit' && !command) continue;
      gates.push({
        name,
        gateType,
        command,
        stageIndex: typeof rec.stageIndex === 'number' && Number.isInteger(rec.stageIndex) && rec.stageIndex >= 0
          ? rec.stageIndex
          : null,
        required: rec.required !== false,
      });
    }
  }

  const tasks: PlannedTaskProposal[] = [];
  if (Array.isArray(parsed.tasks)) {
    for (let i = 0; i < parsed.tasks.length; i++) {
      const item = parsed.tasks[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      const prompt = typeof rec.prompt === 'string'
        ? rec.prompt.trim()
        : (typeof rec.input === 'string' ? rec.input.trim() : '');
      if (!name || !prompt) continue;
      const agentId = typeof rec.agentId === 'string' && rec.agentId.trim()
        ? rec.agentId.trim()
        : 'developer';
      const stage = typeof rec.stage === 'number' && Number.isInteger(rec.stage) && rec.stage >= 0
        ? rec.stage
        : 0;
      const dependsOnIndices = Array.isArray(rec.dependsOnIndices)
        ? rec.dependsOnIndices.filter((idx): idx is number => typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < i)
        : [];
      const ownedPaths = Array.isArray(rec.ownedPaths)
        ? rec.ownedPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
        : [];
      const tags = Array.isArray(rec.tags)
        ? rec.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())
        : [];
      tasks.push({ name, agentId, stage, dependsOnIndices, ownedPaths, prompt, tags });
    }
  }

  if (!specMarkdown && tasks.length === 0) {
    throw new Error('Architect planner returned neither specMarkdown nor tasks');
  }

  return { specMarkdown, acceptanceCriteria, clarifications, gates, tasks };
}

function addMissingGates(pipelineId: string, proposals: PlannedGateProposal[]): number {
  const existing = listPipelineGates(pipelineId);
  const existingKeys = new Set(existing.map((g) => `${g.gateType}::${g.command.trim().toLowerCase()}`));
  let added = 0;
  for (const prop of proposals) {
    const key = `${prop.gateType}::${prop.command.trim().toLowerCase()}`;
    if (existingKeys.has(key)) continue;
    createVerificationGate({
      pipelineId,
      name: prop.name,
      gateType: prop.gateType,
      command: prop.command,
      stageIndex: prop.stageIndex,
      required: prop.required,
      sortOrder: existing.length + added,
    });
    existingKeys.add(key);
    added++;
  }
  return added;
}

/**
 * LLM-driven Autonomous Architect Planner:
 * Inspects the workspace snapshot, invokes the configured Architect LLM without tool permissions
 * to produce a tailored SPEC.md, acceptance criteria, non-overlapping file ownership (`ownedPaths`),
 * verification gates, and task DAG. Falls back gracefully to repo-aware blueprint synthesis if offline.
 */
export async function generateAutonomousPlan(input: {
  pipelineId: string;
  intent?: string;
  model?: string;
  replaceExistingTasks?: boolean;
  freezeSpec?: boolean;
}): Promise<{
  source: 'ai_architect' | 'blueprint_fallback';
  fallbackReason?: string;
  contract: PipelineContract;
  createdIds: string[];
  addedGateCount: number;
  pipeline: ReturnType<typeof getPipeline>;
}> {
  const db = getDb();
  const pipeline = db.prepare(
    'SELECT id, name, description, blueprint_id, autonomy_mode, working_dir, rules FROM pipelines WHERE id = ?',
  ).get(input.pipelineId) as {
    id: string;
    name: string;
    description: string;
    blueprint_id: string | null;
    autonomy_mode: string;
    working_dir: string;
    rules: string;
  } | undefined;
  if (!pipeline) throw new AppError(404, 'Pipeline not found');

  const blueprint = getBlueprint(pipeline.blueprint_id || 'bp_fullstack_saas');
  const stages = db.prepare(
    'SELECT id, name, sort_order FROM pipeline_stages WHERE pipeline_id = ? ORDER BY sort_order ASC',
  ).all(input.pipelineId) as Array<{ id: string; name: string; sort_order: number }>;

  const agents = db.prepare('SELECT id, name, title, default_model FROM agents').all() as Array<{
    id: string;
    name: string;
    title: string | null;
    default_model: string;
  }>;
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const intent = (input.intent || pipeline.description || pipeline.name).trim();
  const snapshot = inspectWorkspaceSnapshot(pipeline.working_dir);
  const autoGates = detectRecommendedGatesFromSnapshot(snapshot);

  // Pick planner model: explicit -> settings.breakdown_model -> architect default -> claude
  let plannerModel = input.model?.trim() || '';
  if (!plannerModel) {
    const setting = db.prepare("SELECT value FROM settings WHERE key = 'breakdown_model'")
      .get() as { value: string } | undefined;
    plannerModel = setting?.value?.trim() || agentMap.get('architect')?.default_model || 'claude';
  }

  const stageList = stages.map((s, idx) => `  - Stage ${idx}: ${s.name}`).join('\n');
  const agentList = agents.map((a) => `  - "${a.id}" (${a.name}${a.title ? ` - ${a.title}` : ''})`).join('\n');
  const scriptKeys = Object.keys(snapshot.scripts);
  const prompt = `You are the Chief Architect of AgentFlow 2.0 Autonomous Software Factory.
Analyze the project intent and repository snapshot, then output ONLY valid JSON (no prose, no markdown outside JSON) defining:
1. A concrete technical specification ("specMarkdown") for .agentflow/SPEC.md.
2. Verifiable acceptance criteria ("acceptanceCriteria").
3. Up to 3 high-impact architectural clarifications if ambiguous ("clarifications").
4. Concrete verification gates ("gates") suitable for this repo.
5. A parallelizable task DAG ("tasks") distributed across stages with STRICTLY NON-OVERLAPPING "ownedPaths" for tasks in the same stage so parallel worktrees never collide.

Project Name: ${pipeline.name}
Blueprint: ${blueprint.name} (${blueprint.category})
Autonomy Mode: ${pipeline.autonomy_mode}
Intent:
${intent}

Existing Rules:
${pipeline.rules || '(none)'}

Available Stages (0-based):
${stageList || '  - Stage 0: Spec\n  - Stage 1: Build\n  - Stage 2: Verify\n  - Stage 3: Ship'}

Available Agents (use exact id):
${agentList}

Workspace Snapshot:
- Exists: ${snapshot.exists}
- Package Name: ${snapshot.packageName ?? '(none)'}
- Top-level entries: ${snapshot.topLevelEntries.slice(0, 25).join(', ') || '(empty directory)'}
- package.json scripts: ${scriptKeys.length > 0 ? scriptKeys.map((k) => `${k}="${snapshot.scripts[k]}"`).join(', ') : '(none)'}
- Recent commits: ${snapshot.recentCommits.join(' | ') || '(none)'}

Return ONLY valid JSON matching this schema:
{
  "specMarkdown": "# ...",
  "acceptanceCriteria": ["..."],
  "clarifications": [{ "id": "q1", "question": "...", "options": ["A", "B"] }],
  "gates": [{ "name": "Unit Tests", "gateType": "command", "command": "npm test", "stageIndex": null, "required": true }],
  "tasks": [
    {
      "name": "Architecture & Schema",
      "agentId": "architect",
      "stage": 0,
      "dependsOnIndices": [],
      "ownedPaths": [".agentflow/SPEC.md", "src/types/"],
      "prompt": "Detailed autonomous instructions...",
      "tags": ["architecture"]
    }
  ]
}`;

  let plan: AutonomousPlanPayload | null = null;
  let fallbackReason: string | undefined;

  try {
    const providerKey = getProviderKey(plannerModel);
    const executor = createExecutor(providerKey);
    const result = await executor.execute({
      prompt,
      workingDir: snapshot.exists ? pipeline.working_dir : process.cwd(),
      timeoutMs: 90_000,
      model: plannerModel,
      maxTokens: 4096,
      forceSkipPermissions: false,
    });
    if (result.exitCode === 0 && result.output.trim()) {
      plan = parseAutonomousPlanJson(result.output);
    } else {
      fallbackReason = result.stderr?.trim().slice(0, 200) || `Planner exited with code ${result.exitCode}`;
    }
  } catch (err) {
    fallbackReason = err instanceof Error ? err.message : 'Planner execution unavailable';
  }

  // Fallback path: repo-aware blueprint synthesis + detected gates
  if (!plan) {
    const existingContract = getLatestContract(input.pipelineId);
    const fallbackSpec = existingContract?.specMarkdown || [
      `# ${pipeline.name} — Specification`,
      '',
      '## Objective',
      intent,
      '',
      '## Repository Snapshot',
      snapshot.topLevelEntries.length > 0
        ? `- Entries: ${snapshot.topLevelEntries.slice(0, 20).join(', ')}`
        : '- Greenfield workspace',
      scriptKeys.length > 0 ? `- Detected scripts: ${scriptKeys.join(', ')}` : '- No package.json scripts detected yet',
    ].join('\n');

    const fallbackClarifications = generateClarificationQuestions(intent, pipeline.blueprint_id);
    const contract = input.freezeSpec
      ? freezePipelineContract({
          pipelineId: input.pipelineId,
          specMarkdown: fallbackSpec,
          clarifications: fallbackClarifications,
        })
      : saveDraftContract({
          pipelineId: input.pipelineId,
          specMarkdown: fallbackSpec,
          clarifications: fallbackClarifications,
        });

    const addedGateCount = addMissingGates(input.pipelineId, autoGates);
    let createdIds: string[] = [];
    const existingTasks = db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE pipeline_id = ?')
      .get(input.pipelineId) as { c: number };
    if (input.replaceExistingTasks || existingTasks.c === 0) {
      if (input.replaceExistingTasks) {
        db.prepare("DELETE FROM tasks WHERE pipeline_id = ? AND status = 'queued'").run(input.pipelineId);
      }
      const synth = synthesizeTasksFromBlueprint(input.pipelineId, intent);
      createdIds = synth.createdIds;
    }

    db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
      .run(
        input.pipelineId,
        logTimestamp(),
        'warning',
        `AI Architect planner fallback (${fallbackReason ?? 'unavailable'}); synthesized repo-aware blueprint plan (+${addedGateCount} gates)`,
      );

    return {
      source: 'blueprint_fallback',
      fallbackReason,
      contract,
      createdIds,
      addedGateCount,
      pipeline: getPipeline(input.pipelineId),
    };
  }

  // Persist AI-generated contract
  const specMarkdown = plan.specMarkdown || getLatestContract(input.pipelineId)?.specMarkdown || `# ${pipeline.name}\n\n${intent}`;
  const contract = input.freezeSpec
    ? freezePipelineContract({
        pipelineId: input.pipelineId,
        specMarkdown,
        acceptanceCriteria: plan.acceptanceCriteria,
        clarifications: plan.clarifications,
      })
    : saveDraftContract({
        pipelineId: input.pipelineId,
        specMarkdown,
        acceptanceCriteria: plan.acceptanceCriteria,
        clarifications: plan.clarifications,
      });

  // Persist recommended + AI-proposed gates (deduped)
  const addedGateCount = addMissingGates(input.pipelineId, [...plan.gates, ...autoGates]);

  // Persist AI-generated tasks with ownedPaths
  const createdIds: string[] = [];
  if (plan.tasks.length > 0) {
    const approvalDefault = pipeline.autonomy_mode === 'supervised' ? 'manual' : 'auto';
    const maxStageIdx = Math.max(0, stages.length - 1);

    db.transaction(() => {
      if (input.replaceExistingTasks) {
        db.prepare("DELETE FROM tasks WHERE pipeline_id = ? AND status = 'queued'").run(input.pipelineId);
      }

      const maxSortRow = db.prepare(
        'SELECT COALESCE(MAX(sort_order), -1) AS mx FROM tasks WHERE pipeline_id = ?',
      ).get(input.pipelineId) as { mx: number };
      let nextSort = (maxSortRow.mx ?? -1) + 1;

      const insertTask = db.prepare(`
        INSERT INTO tasks (
          id, pipeline_id, name, agent_id, model, approval, status,
          stage, stage_id, input, original_input, current_input,
          sort_order, timeout_ms, task_type, owned_paths_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, 1800000, 'planned', ?, ?)
      `);
      const insertDep = db.prepare('INSERT OR IGNORE INTO task_deps (task_id, depends_on_task_id) VALUES (?, ?)');
      const upsertTag = db.prepare('INSERT OR IGNORE INTO tags (id, pipeline_id, name) VALUES (?, ?, ?)');
      const insertTaskTag = db.prepare('INSERT OR IGNORE INTO task_tags (task_id, tag_id) VALUES (?, ?)');

      for (let i = 0; i < plan.tasks.length; i++) {
        const t = plan.tasks[i]!;
        const taskId = `t_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`;
        const resolvedAgent = agentMap.get(t.agentId) ?? agentMap.get('developer');
        const agentId = resolvedAgent?.id ?? 'developer';
        const model = resolvedAgent?.default_model ?? 'claude:sonnet';
        const boundedStage = Math.min(Math.max(0, t.stage), maxStageIdx);
        const stageRow = stages[boundedStage] ?? stages[stages.length - 1];
        const approval = pipeline.autonomy_mode === 'gates_only' && boundedStage === maxStageIdx
          ? 'manual'
          : approvalDefault;

        insertTask.run(
          taskId,
          input.pipelineId,
          t.name,
          agentId,
          model,
          approval,
          boundedStage,
          stageRow?.id ?? null,
          t.prompt,
          t.prompt,
          t.prompt,
          nextSort++,
          JSON.stringify(t.ownedPaths),
          logTimestamp(),
        );
        for (const rawTag of t.tags) {
          const cleanTag = rawTag.trim().slice(0, 48);
          if (!cleanTag) continue;
          const tagId = `tag_${input.pipelineId}_${cleanTag.toLowerCase().replace(/\s+/g, '_')}`;
          upsertTag.run(tagId, input.pipelineId, cleanTag);
          insertTaskTag.run(taskId, tagId);
        }
        createdIds.push(taskId);
      }

      for (let i = 0; i < plan.tasks.length; i++) {
        const t = plan.tasks[i]!;
        const taskId = createdIds[i]!;
        for (const depIdx of t.dependsOnIndices) {
          const depId = createdIds[depIdx];
          if (depId && depId !== taskId) {
            insertDep.run(taskId, depId);
          }
        }
      }

      db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
        .run(
          input.pipelineId,
          logTimestamp(),
          'success',
          `AI Architect generated SPEC.md, ${createdIds.length} task(s), and +${addedGateCount} gate(s)`,
        );
    })();

    // Auto-serialize any same-stage tasks with overlapping ownedPaths immediately after plan creation
    try {
      serializeOverlappingTasks(input.pipelineId);
    } catch { /* non-fatal */ }
  }

  return {
    source: 'ai_architect',
    contract,
    createdIds,
    addedGateCount,
    pipeline: getPipeline(input.pipelineId),
  };
}
