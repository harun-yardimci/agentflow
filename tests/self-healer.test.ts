import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';
import type { GateRunRecord } from '../server/engine/verification-runner.js';

let testDb: Database.Database;

vi.mock('../server/db/connection.js', () => ({
  getDb: () => testDb,
}));

const { evaluateSelfHeal } = await import('../server/engine/self-healer.js');
const { getPipelineBudgetStatus, enforcePipelineBudget } = await import('../server/engine/budget-guard.js');

function makeFailedRun(stderr: string): GateRunRecord {
  return {
    id: 'grun_1',
    gateId: 'gate_1',
    gateName: 'vitest',
    gateType: 'command',
    pipelineId: 'p1',
    taskId: 't1',
    runId: null,
    attemptNumber: 1,
    status: 'failed',
    exitCode: 1,
    stdout: '',
    stderr,
    durationMs: 420,
    createdAt: new Date().toISOString(),
  };
}

describe('self-healer & budget-guard', () => {
  let workDir: string;

  beforeEach(() => {
    testDb = createTestDb();
    workDir = mkdtempSync(join(tmpdir(), 'af-heal-test-'));

    testDb.prepare("INSERT INTO pipelines (id, name, status, created, working_dir, budget_cap_usd) VALUES ('p1', 'Factory 1', 'running', '2026-12-18 10:00', ?, 10.0)").run(workDir);
    testDb.prepare("INSERT INTO agents (id, name, default_model, escalation_model) VALUES ('qa', 'Sentinel', 'claude:sonnet', 'claude:opus')").run();
    testDb.prepare("INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, cost_usd) VALUES ('t1', 'p1', 'QA Suite', 'qa', 'claude:sonnet', 'auto', 'running', 1, 'Verify', 0)").run();
  });

  afterEach(() => {
    testDb.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  it('starts self-healing on first failure without escalation, then escalates on second distinct failure', () => {
    const first = evaluateSelfHeal({
      pipelineId: 'p1',
      taskId: 't1',
      agentId: 'qa',
      currentModel: 'claude:sonnet',
      currentHealCount: 0,
      maxHealLoops: 3,
      failedRuns: [makeFailedRun('AssertionError: expected 200 to equal 201')],
      workingDir: workDir,
    });

    expect(first.shouldHeal).toBe(true);
    expect(first.nextHealCount).toBe(1);
    expect(first.escalatedModel).toBeNull();
    expect(first.feedbackPrompt).toContain('Self-Heal Attempt 1/3');

    const second = evaluateSelfHeal({
      pipelineId: 'p1',
      taskId: 't1',
      agentId: 'qa',
      currentModel: 'claude:sonnet',
      currentHealCount: 1,
      maxHealLoops: 3,
      failedRuns: [makeFailedRun('SQLITE_CONSTRAINT_UNIQUE: transactions.hash')],
      workingDir: workDir,
    });

    expect(second.shouldHeal).toBe(true);
    expect(second.nextHealCount).toBe(2);
    expect(second.escalatedModel).toBe('claude:opus');
    expect(second.feedbackPrompt).toContain('automatically escalated');
  });

  it('halts healing when thrashing on identical failure signature', () => {
    evaluateSelfHeal({
      pipelineId: 'p1',
      taskId: 't1',
      agentId: 'qa',
      currentModel: 'claude:sonnet',
      currentHealCount: 0,
      maxHealLoops: 3,
      failedRuns: [makeFailedRun('Same error 123ms')],
      workingDir: workDir,
    });

    const repeated = evaluateSelfHeal({
      pipelineId: 'p1',
      taskId: 't1',
      agentId: 'qa',
      currentModel: 'claude:sonnet',
      currentHealCount: 1,
      maxHealLoops: 3,
      failedRuns: [makeFailedRun('Same error 999ms')],
      workingDir: workDir,
    });

    expect(repeated.shouldHeal).toBe(false);
    expect(repeated.thrashDetected).toBe(true);
  });

  it('enforces budget warning at 80% and halts dispatch at 100%', () => {
    testDb.prepare("UPDATE tasks SET cost_usd = 8.5 WHERE id = 't1'").run();
    const warn = enforcePipelineBudget('p1');
    expect(warn.allowed).toBe(true);
    expect(warn.status.state).toBe('warning');
    expect(warn.status.percent).toBe(85);

    testDb.prepare("UPDATE tasks SET cost_usd = 10.25 WHERE id = 't1'").run();
    const blocked = enforcePipelineBudget('p1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.status.state).toBe('exceeded');

    const status = getPipelineBudgetStatus('p1');
    expect(status.spentUsd).toBeCloseTo(10.25, 2);

    const pRow = testDb.prepare("SELECT status FROM pipelines WHERE id = 'p1'").get() as { status: string };
    expect(pRow.status).toBe('paused');
  });
});
