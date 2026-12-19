import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;

vi.mock('../server/db/connection.js', () => ({
  getDb: () => testDb,
}));

const { runStageMergeTrain } = await import('../server/engine/merge-train.js');
const {
  handleDirectorDirective,
  listBlackboard,
  upsertBlackboardEntry,
} = await import('../server/engine/director-service.js');

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

describe('Phase 3: Auto-Merge Train, Director Directives & Blackboard', () => {
  let repoDir: string;

  beforeEach(() => {
    testDb = createTestDb();
    repoDir = mkdtempSync(join(tmpdir(), 'af-train-test-'));

    git(['init', '-b', 'main'], repoDir);
    git(['config', 'user.email', 'test@agentflow.dev'], repoDir);
    git(['config', 'user.name', 'Test'], repoDir);
    writeFileSync(join(repoDir, 'README.md'), '# Base\n');
    git(['add', '-A'], repoDir);
    git(['commit', '-m', 'chore: init'], repoDir);

    testDb.prepare("INSERT INTO agents (id, name, default_model) VALUES ('developer', 'Forge', 'codex:gpt-6-sol')").run();
    testDb.prepare("INSERT INTO agents (id, name, default_model) VALUES ('qa', 'Sentinel', 'claude:sonnet')").run();
    testDb.prepare("INSERT INTO pipelines (id, name, status, created, working_dir, git_branch, integration_branch, autonomy_mode) VALUES ('p1', 'Train App', 'running', '2026-12-18 12:00', ?, 'main', 'pipeline/train-app', 'autopilot')").run(repoDir);
    testDb.prepare("INSERT INTO pipeline_stages (id, pipeline_id, name, sort_order) VALUES ('s0', 'p1', 'Build', 0)").run();
  });

  afterEach(() => {
    testDb.close();
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('merges parallel completed task branches into the integration branch cleanly', () => {
    // Create branch task/t1 with file a.ts
    git(['checkout', '-b', 'task/t1', 'main'], repoDir);
    writeFileSync(join(repoDir, 'a.ts'), 'export const a = 1;\n');
    git(['add', '-A'], repoDir);
    git(['commit', '-m', 'feat: add a'], repoDir);

    // Create branch task/t2 from main with file b.ts
    git(['checkout', '-b', 'task/t2', 'main'], repoDir);
    writeFileSync(join(repoDir, 'b.ts'), 'export const b = 2;\n');
    git(['add', '-A'], repoDir);
    git(['commit', '-m', 'feat: add b'], repoDir);

    // Return host checkout to main
    git(['checkout', 'main'], repoDir);

    testDb.prepare("INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, sort_order) VALUES ('t1', 'p1', 'API A', 'developer', 'codex:gpt-6-sol', 'auto', 'completed', 0, 'A', 0)").run();
    testDb.prepare("INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, sort_order) VALUES ('t2', 'p1', 'API B', 'developer', 'codex:gpt-6-sol', 'auto', 'completed', 0, 'B', 1)").run();

    const result = runStageMergeTrain('p1', 0);
    expect(result.conflictTaskId).toBeNull();
    expect(result.mergedTaskIds).toEqual(['t1', 't2']);
    expect(result.integrationBranch).toBe('pipeline/train-app');

    // Both files exist on the integration branch while main remains untouched
    const filesOnTrain = git(['ls-tree', '--name-only', 'pipeline/train-app'], repoDir);
    expect(filesOnTrain).toContain('a.ts');
    expect(filesOnTrain).toContain('b.ts');

    const filesOnMain = git(['ls-tree', '--name-only', 'main'], repoDir);
    expect(filesOnMain).not.toContain('a.ts');
  });

  it('processes Director budget updates, task injections, and shared blackboard entries', () => {
    const budgetRes = handleDirectorDirective('p1', 'budget $25', { autoStart: false });
    expect(budgetRes.action).toBe('budget_updated');
    const pRow = testDb.prepare("SELECT budget_cap_usd FROM pipelines WHERE id = 'p1'").get() as { budget_cap_usd: number };
    expect(pRow.budget_cap_usd).toBe(25);

    const injectRes = handleDirectorDirective('p1', 'Add Vitest regression test for duplicate email ingest', { autoStart: false });
    expect(injectRes.action).toBe('task_injected');
    expect(injectRes.taskId).toBeTruthy();

    const taskRow = testDb.prepare('SELECT agent_id, name FROM tasks WHERE id = ?').get(injectRes.taskId) as { agent_id: string; name: string };
    expect(taskRow.agent_id).toBe('qa');
    expect(taskRow.name).toContain('Director:');

    upsertBlackboardEntry({
      pipelineId: 'p1',
      category: 'decision',
      key: 'auth_strategy',
      value: 'Use HTTP-only session cookies',
    });

    const entries = listBlackboard('p1');
    expect(entries.some((e) => e.key === 'auth_strategy')).toBe(true);
    expect(entries.some((e) => e.category === 'directive')).toBe(true);
  });
});
