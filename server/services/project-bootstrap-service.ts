import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { createPipeline, getPipeline } from './pipeline-service.js';
import { getBlueprint } from './blueprint-service.js';
import { createVerificationGate } from '../engine/verification-runner.js';
import { addDefaultReviewGate, addDetectedGates, isAutoGatesEnabled } from './gate-detection-service.js';
import { saveDraftContract, synthesizeTasksFromBlueprint } from './spec-planner-service.js';
import { ensureCiWorkflow } from './github-delivery-service.js';

function detectExistingGitBranch(repoDir: string): string {
  try {
    const sym = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: repoDir,
      stdio: 'pipe',
    }).toString().trim();
    if (sym) return sym;
  } catch {
    // Detached HEAD or non-git directory
  }
  try {
    const originHead = execFileSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
      cwd: repoDir,
      stdio: 'pipe',
    }).toString().trim();
    if (originHead.startsWith('origin/')) {
      return originHead.slice('origin/'.length);
    }
  } catch {
    // Ignore missing remote HEAD
  }
  return 'main';
}

export interface BootstrapProjectInput {
  name: string;
  intent: string;
  blueprintId: string;
  createNew: boolean;
  /** Parent directory when createNew=true (defaults to ~/agentflow-projects or settings.working_directory) */
  parentDir?: string;
  /** Existing directory when createNew=false */
  workingDir?: string;
  /** Custom folder slug when createNew=true */
  slug?: string;
  autonomyMode?: 'autopilot' | 'gates_only' | 'supervised';
  budgetCapUsd?: number | null;
  rules?: string;
  /** If true, immediately materialize blueprint task DAG from the spec */
  synthesizeTasks?: boolean;
  /** Additional command gates (e.g. ["npm run typecheck", "npm test"]) */
  extraCommandGates?: Array<{ name: string; command: string; stageIndex?: number | null }>;
}

export function sanitizeSlug(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || `project-${Date.now().toString(36)}`;
}

function resolveDefaultProjectsRoot(): string {
  const db = getDb();
  const row = db.prepare("SELECT value FROM settings WHERE key = 'working_directory'")
    .get() as { value: string } | undefined;
  const configured = row?.value?.trim();
  if (configured && existsSync(configured)) {
    return configured;
  }
  return join(homedir(), 'agentflow-projects');
}

function initializeGitRepository(projectDir: string, projectName: string, blueprintName: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: projectDir, stdio: 'pipe' });

  git(['init', '-b', 'main']);

  // Ensure commit succeeds even on clean CI / headless hosts without global user.name/email
  try {
    git(['config', 'user.email']);
  } catch {
    git(['config', 'user.email', 'factory@agentflow.local']);
  }
  try {
    git(['config', 'user.name']);
  } catch {
    git(['config', 'user.name', 'AgentFlow Factory']);
  }

  git(['add', '-A']);
  git(['commit', '-m', `chore(factory): bootstrap ${projectName} (${blueprintName})`]);
}

/**
 * Provision a new zero-to-one project directory (or attach to an existing repo),
 * wire its Factory Blueprint, verification gates, draft contract, and optionally
 * synthesize the initial autonomous task DAG.
 */
export function bootstrapFactoryProject(input: BootstrapProjectInput) {
  const blueprint = getBlueprint(input.blueprintId);
  const autonomyMode = input.autonomyMode ?? blueprint.autonomyMode;
  const budgetCapUsd = input.budgetCapUsd !== undefined ? input.budgetCapUsd : blueprint.defaultBudgetUsd;
  const slug = sanitizeSlug(input.slug || input.name);

  let targetDir: string;

  if (input.createNew) {
    const baseRoot = resolve(input.parentDir?.trim() || resolveDefaultProjectsRoot());
    mkdirSync(baseRoot, { recursive: true });
    targetDir = resolve(baseRoot, slug);

    // Guard against path traversal outside baseRoot (and disallow targeting baseRoot itself)
    if (!targetDir.startsWith(baseRoot + sep)) {
      throw new AppError(400, 'Invalid project slug or target directory');
    }

    if (existsSync(targetDir)) {
      throw new AppError(409, `Target directory already exists: ${targetDir}`);
    }

    mkdirSync(join(targetDir, '.agentflow'), { recursive: true });

    writeFileSync(
      join(targetDir, '.gitignore'),
      ['node_modules/', 'dist/', '.env', '.env.local', '.worktrees/', '.agentflow/context-packets/', '.attachments/', '*.log', '.DS_Store', ''].join('\n'),
      'utf-8',
    );

    writeFileSync(
      join(targetDir, 'README.md'),
      `# ${input.name.trim()}\n\n> Generated by **AgentFlow 3.0 Autonomous Project Factory** using blueprint \`${blueprint.name}\`.\n\n## Goal\n\n${input.intent.trim()}\n`,
      'utf-8',
    );

    writeFileSync(
      join(targetDir, '.agentflow', 'factory.json'),
      JSON.stringify({
        version: '3.0',
        name: input.name.trim(),
        slug,
        blueprintId: blueprint.id,
        blueprintName: blueprint.name,
        autonomyMode,
        budgetCapUsd,
        createdAt: new Date().toISOString(),
      }, null, 2) + '\n',
      'utf-8',
    );

    if (blueprint.config.scaffoldFiles) {
      for (const [relPath, fileContent] of Object.entries(blueprint.config.scaffoldFiles)) {
        const dest = resolve(targetDir, relPath);
        if (!dest.startsWith(targetDir + sep)) continue;
        mkdirSync(resolve(dest, '..'), { recursive: true });
        writeFileSync(dest, fileContent, 'utf-8');
      }
    }

    // Automatically scaffold a matching `.github/workflows/ci.yml` so new zero-to-one factories ship CI-ready
    try {
      ensureCiWorkflow(targetDir, blueprint.id, false);
    } catch { /* non-fatal */ }

    initializeGitRepository(targetDir, input.name.trim(), blueprint.name);
  } else {
    const existingDir = input.workingDir?.trim();
    if (!existingDir) {
      throw new AppError(400, 'workingDir is required when attaching to an existing repository');
    }
    targetDir = resolve(existingDir);
    if (!existsSync(targetDir)) {
      throw new AppError(400, `Working directory does not exist: ${targetDir}`);
    }
  }

  const combinedRules = [blueprint.config.defaultRules, input.rules?.trim()]
    .filter(Boolean)
    .join('\n\n');

  let detectedGitBranch = 'main';
  if (!input.createNew) {
    detectedGitBranch = detectExistingGitBranch(targetDir);
  }

  const pipeline = createPipeline({
    name: input.name.trim(),
    description: input.intent.trim(),
    rules: combinedRules,
    enabledAgents: blueprint.config.enabledAgents,
    workingDir: targetDir,
    gitBranch: detectedGitBranch,
    autonomyMode,
    budgetCapUsd,
    blueprintId: blueprint.id,
    autoGates: false, // added below, after the blueprint and caller gates they must not duplicate
    stages: blueprint.config.stages.map((s, idx) => ({
      name: s.name,
      sortOrder: idx,
      color: s.color,
      maxParallel: s.maxParallel,
    })),
  });

  // Persist integration branch convention on pipeline
  const db = getDb();
  const integrationBranch = `pipeline/${slug}`;
  db.prepare('UPDATE pipelines SET integration_branch = ? WHERE id = ?')
    .run(integrationBranch, pipeline.id);

  // Register blueprint default gates + any extra command gates
  let sortOrder = 0;
  for (const gate of blueprint.config.defaultGates) {
    // Older blueprints can hold empty gates, which are rejected now. They never checked anything.
    if (!gate.command.trim() && (gate.gateType === 'command' || gate.gateType === 'artifact_exists')) continue;
    createVerificationGate({
      pipelineId: pipeline.id,
      name: gate.name,
      gateType: gate.gateType,
      command: gate.command,
      stageIndex: gate.stageIndex,
      required: gate.required,
      timeoutMs: gate.timeoutMs,
      sortOrder: sortOrder++,
    });
  }

  if (input.extraCommandGates) {
    for (const extra of input.extraCommandGates) {
      if (!extra.command.trim()) continue;
      createVerificationGate({
        pipelineId: pipeline.id,
        name: extra.name.trim() || extra.command.trim(),
        gateType: 'command',
        command: extra.command.trim(),
        stageIndex: extra.stageIndex ?? null,
        required: true,
        sortOrder: sortOrder++,
      });
    }
  }

  // A new project has no scripts to run yet. Its gates come from the planner or "Detect from project".
  if (!input.createNew && isAutoGatesEnabled()) {
    addDetectedGates(pipeline.id, targetDir);
  }
  if (isAutoGatesEnabled()) addDefaultReviewGate(pipeline.id, autonomyMode);

  // Create initial draft contract
  const contract = saveDraftContract({
    pipelineId: pipeline.id,
    specMarkdown: [
      `# ${input.name.trim()} — Specification`,
      '',
      `## Objective`,
      input.intent.trim(),
      '',
      `## Blueprint`,
      `- Template: ${blueprint.name} (\`${blueprint.id}\`)`,
      `- Autonomy Mode: ${autonomyMode}`,
      budgetCapUsd ? `- Budget Cap: $${budgetCapUsd.toFixed(2)}` : '- Budget Cap: Unlimited',
      '',
      '## Architecture & Contracts',
      '_Pending Spec Freeze — clarify open decisions and freeze before parallel build._',
    ].join('\n'),
    acceptanceCriteria: [
      'All automated verification gates pass cleanly',
      'All worktree changes committed cleanly without unresolved merge conflicts',
      'Core objective features implemented end-to-end as specified',
    ],
  });

  if (input.synthesizeTasks) {
    synthesizeTasksFromBlueprint(pipeline.id, input.intent.trim());
  }

  return {
    pipeline: getPipeline(pipeline.id),
    contract,
    workingDir: targetDir,
    integrationBranch,
  };
}
