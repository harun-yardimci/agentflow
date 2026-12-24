import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;

vi.mock('../server/db/connection.js', () => ({
  getDb: () => testDb,
}));

const { listBlueprints, createBlueprint, deleteBlueprint } = await import('../server/services/blueprint-service.js');
const { bootstrapFactoryProject } = await import('../server/services/project-bootstrap-service.js');
const {
  freezePipelineContract,
  generateClarificationQuestions,
  getLatestContract,
  inspectWorkspaceSnapshot,
} = await import('../server/services/spec-planner-service.js');
const { listPipelineGates } = await import('../server/engine/verification-runner.js');

describe('Phase 2: Factory Blueprints, Zero-to-One Bootstrap & Spec-First Planner', () => {
  let rootDir: string;

  beforeEach(() => {
    testDb = createTestDb();
    rootDir = mkdtempSync(join(tmpdir(), 'af-factory-root-'));

    // Seed crew agents used by built-in blueprints
    const ins = testDb.prepare('INSERT INTO agents (id, name, default_model) VALUES (?, ?, ?)');
    ins.run('architect', 'Atlas', 'claude:sonnet');
    ins.run('developer', 'Forge', 'codex:gpt-6-sol');
    ins.run('designer', 'Pixel', 'claude:sonnet');
    ins.run('qa', 'Sentinel', 'claude:sonnet');
    ins.run('deploy', 'Rocket', 'codex:gpt-6-sol');
    ins.run('product', 'Compass', 'claude:sonnet');
  });

  afterEach(() => {
    testDb.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('seeds built-in blueprints and allows custom blueprint CRUD', () => {
    const builtins = listBlueprints();
    expect(builtins.length).toBeGreaterThanOrEqual(5);
    expect(builtins.some((b) => b.id === 'bp_fullstack_saas')).toBe(true);

    const custom = createBlueprint({
      name: 'Rust Worker',
      description: 'Async worker binary',
      category: 'systems',
      autonomyMode: 'autopilot',
      defaultBudgetUsd: 12,
      config: {
        stages: [{ name: 'Build', color: '#FF8A00', maxParallel: 2 }],
        enabledAgents: ['developer', 'qa'],
        defaultGates: [],
        defaultRules: 'cargo clippy -- -D warnings',
        taskTemplates: [],
      },
    });

    expect(custom.isBuiltin).toBe(false);
    expect(deleteBlueprint(custom.id)).toEqual({ deleted: true });
  });

  it('bootstraps a zero-to-one project with git init, factory manifest, gates, and synthesized tasks', () => {
    const result = bootstrapFactoryProject({
      name: 'Hane Finans',
      intent: 'Build a family expense tracker with bank email ingest and monthly category budgets.',
      blueprintId: 'bp_fullstack_saas',
      createNew: true,
      parentDir: rootDir,
      autonomyMode: 'autopilot',
      budgetCapUsd: 15,
      synthesizeTasks: true,
      extraCommandGates: [{ name: 'Typecheck', command: 'npm run typecheck' }],
    });

    expect(existsSync(join(result.workingDir, '.git'))).toBe(true);
    expect(existsSync(join(result.workingDir, '.agentflow', 'factory.json'))).toBe(true);
    expect(existsSync(join(result.workingDir, 'README.md'))).toBe(true);
    expect(result.pipeline.autonomyMode).toBe('autopilot');
    expect(result.pipeline.budgetCapUsd).toBe(15);
    expect(result.pipeline.integrationBranch).toBe('pipeline/hane-finans');
    expect(result.pipeline.tasks.length).toBe(5);
    expect(result.pipeline.tasks[1]?.ownedPaths.length).toBeGreaterThan(0);

    const gates = listPipelineGates(result.pipeline.id);
    expect(gates.length).toBe(3); // Clean Git Commit + Typecheck + AI Review

    const snap = inspectWorkspaceSnapshot(result.workingDir);
    expect(snap.exists).toBe(true);
    expect(snap.recentCommits.length).toBeGreaterThanOrEqual(1);
  });

  it('generates clarification questions and freezes SPEC.md into workspace and blackboard', () => {
    const questions = generateClarificationQuestions('Build a SaaS invoice tracker', 'bp_fullstack_saas');
    expect(questions.length).toBeGreaterThan(0);
    expect(questions.length).toBeLessThanOrEqual(3);

    const boot = bootstrapFactoryProject({
      name: 'Invoice Pilot',
      intent: 'Build a SaaS invoice tracker',
      blueprintId: 'bp_fullstack_saas',
      createNew: true,
      parentDir: rootDir,
      synthesizeTasks: false,
    });

    const answered = questions.map((q) => ({ ...q, answer: q.options[0] }));
    const frozen = freezePipelineContract({
      pipelineId: boot.pipeline.id,
      clarifications: answered,
      acceptanceCriteria: ['No duplicate invoices', 'PDF export works'],
    });

    expect(frozen.status).toBe('frozen');
    expect(frozen.frozenAt).not.toBeNull();
    expect(frozen.specMarkdown).toContain('Clarified Decisions');
    expect(frozen.specMarkdown).toContain('AC-01: No duplicate invoices');

    const diskSpec = readFileSync(join(boot.workingDir, '.agentflow', 'SPEC.md'), 'utf-8');
    expect(diskSpec).toContain('AC-02: PDF export works');

    const latest = getLatestContract(boot.pipeline.id);
    expect(latest?.status).toBe('frozen');

    const bbRow = testDb.prepare(
      "SELECT value FROM blackboard_entries WHERE pipeline_id = ? AND category = 'contract'",
    ).get(boot.pipeline.id) as { value: string } | undefined;
    expect(bbRow?.value).toContain('Invoice Pilot');
  });
});
