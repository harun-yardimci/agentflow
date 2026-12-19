import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;

vi.mock('../server/db/connection.js', () => ({
  getDb: () => testDb,
}));

const {
  createVerificationGate,
  listPipelineGates,
  listTaskGateRuns,
  runVerificationGatesForTask,
  deleteVerificationGate,
} = await import('../server/engine/verification-runner.js');

describe('verification-runner', () => {
  let workDir: string;

  beforeEach(() => {
    testDb = createTestDb();
    workDir = mkdtempSync(join(tmpdir(), 'af-gate-test-'));

    testDb.prepare("INSERT INTO pipelines (id, name, status, created, working_dir) VALUES ('p1', 'Test Factory', 'running', '2026-12-18 10:00', ?)").run(workDir);
    testDb.prepare("INSERT INTO agents (id, name, default_model) VALUES ('developer', 'Forge', 'codex:gpt-6-sol')").run();
    testDb.prepare("INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input) VALUES ('t1', 'p1', 'Build API', 'developer', 'codex:gpt-6-sol', 'auto', 'running', 1, 'Build it')").run();
  });

  afterEach(() => {
    testDb.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  it('passes immediately when no gates are configured', async () => {
    const result = await runVerificationGatesForTask({
      pipelineId: 'p1',
      taskId: 't1',
      taskName: 'Build API',
      stage: 1,
      workingDir: workDir,
      runId: null,
      attemptNumber: 1,
    });

    expect(result.passed).toBe(true);
    expect(result.totalGates).toBe(0);
  });

  it('runs command gates and records pass/fail runs', async () => {
    createVerificationGate({
      pipelineId: 'p1',
      name: 'Echo Pass',
      gateType: 'command',
      command: 'echo "all good"',
      required: true,
    });
    const failGate = createVerificationGate({
      pipelineId: 'p1',
      stageIndex: 1,
      name: 'Failing Check',
      gateType: 'command',
      command: 'echo "type error in index.ts" >&2 && exit 1',
      required: true,
    });

    expect(listPipelineGates('p1')).toHaveLength(2);

    const summary = await runVerificationGatesForTask({
      pipelineId: 'p1',
      taskId: 't1',
      taskName: 'Build API',
      stage: 1,
      workingDir: workDir,
      runId: null,
      attemptNumber: 1,
    });

    expect(summary.passed).toBe(false);
    expect(summary.requiredFailed).toHaveLength(1);
    expect(summary.requiredFailed[0]?.gateId).toBe(failGate.id);
    expect(summary.requiredFailed[0]?.stderr).toContain('type error in index.ts');

    const storedRuns = listTaskGateRuns('t1');
    expect(storedRuns).toHaveLength(2);

    const taskRow = testDb.prepare('SELECT verification_status FROM tasks WHERE id = ?').get('t1') as { verification_status: string };
    expect(taskRow.verification_status).toBe('failed');

    expect(deleteVerificationGate(failGate.id)).toBe(true);
    expect(listPipelineGates('p1')).toHaveLength(1);
  });

  it('enforces git_clean_commit gate', async () => {
    execFileSync('git', ['init', '-b', 'main'], { cwd: workDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@agentflow.dev'], { cwd: workDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workDir, stdio: 'pipe' });
    writeFileSync(join(workDir, 'README.md'), '# hello\n');
    execFileSync('git', ['add', '-A'], { cwd: workDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: workDir, stdio: 'pipe' });

    createVerificationGate({
      pipelineId: 'p1',
      name: 'Clean Git Commit',
      gateType: 'git_clean_commit',
      required: true,
    });

    // Dirty file should fail
    writeFileSync(join(workDir, 'dirty.ts'), 'export const x = 1;\n');
    const failResult = await runVerificationGatesForTask({
      pipelineId: 'p1',
      taskId: 't1',
      taskName: 'Build API',
      stage: 1,
      workingDir: workDir,
      runId: null,
      attemptNumber: 1,
    });
    expect(failResult.passed).toBe(false);
    expect(failResult.requiredFailed[0]?.stderr).toContain('Uncommitted changes');

    // After committing, gate passes — even if .agentflow/SPEC.md is present
    execFileSync('git', ['add', '-A'], { cwd: workDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'feat: add dirty.ts'], { cwd: workDir, stdio: 'pipe' });
    mkdirSync(join(workDir, '.agentflow'), { recursive: true });
    writeFileSync(join(workDir, '.agentflow', 'SPEC.md'), '# frozen spec\n');
    const passResult = await runVerificationGatesForTask({
      pipelineId: 'p1',
      taskId: 't1',
      taskName: 'Build API',
      stage: 1,
      workingDir: workDir,
      runId: null,
      attemptNumber: 2,
    });
    expect(passResult.passed).toBe(true);
  });

  it('blocks dangerous command gates against safety rules', () => {
    testDb.prepare(
      "INSERT INTO safety_rules (id, rule_type, pattern, severity, description, enabled) VALUES ('sr_rm', 'command_blacklist', ?, 'block', 'Block recursive root delete', 1)",
    ).run('rm\\s+-rf\\s+/');

    expect(() =>
      createVerificationGate({
        pipelineId: 'p1',
        name: 'Dangerous Gate',
        gateType: 'command',
        command: 'rm -rf /tmp/foo && rm -rf /',
        required: true,
      }),
    ).toThrow(/Blocked unsafe gate command/i);
  });

  it('validates artifact_exists gate and blocks path traversal', async () => {
    writeFileSync(join(workDir, 'SPEC.md'), '# spec\n');
    createVerificationGate({
      pipelineId: 'p1',
      name: 'Spec Artifact',
      gateType: 'artifact_exists',
      command: 'SPEC.md, ../escape.txt',
      required: true,
    });

    const summary = await runVerificationGatesForTask({
      pipelineId: 'p1',
      taskId: 't1',
      taskName: 'Build API',
      stage: 1,
      workingDir: workDir,
      runId: null,
      attemptNumber: 1,
    });
    expect(summary.passed).toBe(false);
    expect(summary.requiredFailed[0]?.stderr).toContain('blocked path traversal');
  });
});
