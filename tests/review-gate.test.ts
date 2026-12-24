import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import express from 'express';
import type { ExecutorInput, ExecutorResult } from '../server/executor/types.js';
import { createTestDb } from './helpers/test-db.js';

let db: Database.Database;
vi.mock('../server/db/connection.js', () => ({
  getDb: () => db,
  closeDb: () => db?.close(),
  getDbPath: () => ':memory:',
}));

const calls: ExecutorInput[] = [];
let respond: (input: ExecutorInput) => Partial<ExecutorResult> | Promise<Partial<ExecutorResult>>;
const abort = vi.fn();
vi.mock('../server/executor/index.js', () => ({
  createExecutor: () => ({
    type: 'cli',
    abort,
    execute: async (input: ExecutorInput) => {
      calls.push(input);
      return {
        output: '', exitCode: 0, tokens: 10, durationMs: 1, stderr: '', artifacts: [], ...await respond(input),
      };
    },
  }),
}));

const { createVerificationGate, listPipelineGates, runPipelineFinalGates, runVerificationGatesForTask } =
  await import('../server/engine/verification-runner.js');
const { collectTaskChange, parseReviewVerdict } = await import('../server/engine/review-gate.js');
const { evaluateSelfHeal } = await import('../server/engine/self-healer.js');
const { getPipelineBudgetStatus } = await import('../server/engine/budget-guard.js');
const { selectReviewerModels } = await import('../server/engine/model-router.js');
const { createPipeline } = await import('../server/services/pipeline-service.js');
const { default: eventsRoutes } = await import('../server/routes/events.js');
const { buildCliArgs, CLI_TEMPLATES } = await import('../server/executor/cli-templates.js');
const { buildAgentContainerArgs } = await import('../server/executor/docker-sandbox.js');

const reply = (verdict: string, findings: object[] = [], cost = 0.25) => ({
  output: JSON.stringify({
    type: 'result', total_cost_usd: cost,
    result: `\`\`\`json\n${JSON.stringify({ verdict, summary: 'Summary.', findings })}\n\`\`\``,
  }),
});
const blocking = { severity: 'blocking', file: 'a.ts', line: 1, issue: 'Crashes on empty input', fix: 'Guard it' };

describe('AI review gate', () => {
  let dir: string;
  let base: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  const commit = (file: string, body: string) => {
    writeFileSync(join(dir, file), body);
    git('add', '-A');
    git('commit', '-qm', `change ${file}`);
  };
  const addTask = (id: string, baseSha: string | null, name = id) => {
    db.prepare("INSERT INTO tasks (id, pipeline_id, name, agent_id, model, input, stage) VALUES (?, 'p1', ?, 'a1', 'codex:gpt-6.3-astra', ?, 0)")
      .run(id, name, `Do ${id}`);
    db.prepare("INSERT INTO task_cycles (id, task_id, cycle_number, started_at, base_sha) VALUES (?, ?, 1, 'now', ?)")
      .run(`c_${id}`, id, baseSha);
    db.prepare("INSERT INTO execution_runs (id, task_id, cycle_id, status, started_at, model_used) VALUES (?, ?, ?, 'completed', 'now', 'codex:gpt-6.3-astra')")
      .run(`r_${id}`, id, `c_${id}`);
  };
  const verify = (taskId = 't1', extra = {}) => runVerificationGatesForTask({
    pipelineId: 'p1', taskId, taskName: taskId, stage: 0, workingDir: dir, runId: `r_${taskId}`, attemptNumber: 1, ...extra,
  });

  beforeEach(() => {
    db = createTestDb();
    calls.length = 0;
    abort.mockClear();
    dir = mkdtempSync(join(tmpdir(), 'af-review-test-'));
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    commit('a.ts', 'export const a = 1;\n');
    base = git('rev-parse', 'HEAD');
    db.prepare("INSERT INTO agents (id, name, prompt) VALUES ('a1', 'A', 'p')").run();
    db.prepare("INSERT INTO pipelines (id, name, created, working_dir) VALUES ('p1', 'P', 'now', ?)").run(dir);
    addTask('t1', base);
    createVerificationGate({ pipelineId: 'p1', name: 'AI Review', gateType: 'ai_review' });
    respond = () => reply('approve');
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('sends the cumulative change to a read-only reviewer from another provider', async () => {
    commit('a.ts', 'export const a = 2;\n');
    commit('b.ts', 'export const b = 3;\n');
    writeFileSync(join(dir, 'untracked.ts'), 'export const u = 4;\n');

    expect((await verify()).passed).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ readOnly: true });
    expect(calls[0]!.model.startsWith('codex')).toBe(false);
    for (const text of ['Do t1', '+export const a = 2', '+export const b = 3', '+export const u = 4']) {
      expect(calls[0]!.prompt).toContain(text);
    }
    expect(git('status', '--porcelain')).toBe('?? untracked.ts');
    expect(getPipelineBudgetStatus('p1').spentUsd).toBe(0.25);
  });

  it('returns blocking findings to the author and shows them to the next review', async () => {
    commit('a.ts', 'export const a = 2;\n');
    // An approval that lists a blocking finding is still a rejection.
    respond = () => reply('approve', [blocking]);
    const failed = await verify();
    expect(failed.passed).toBe(false);

    const heal = evaluateSelfHeal({
      pipelineId: 'p1', taskId: 't1', agentId: 'a1', currentModel: 'codex:gpt-6.3-astra',
      currentHealCount: 0, maxHealLoops: 3, failedRuns: failed.requiredFailed, workingDir: dir,
    });
    expect(heal.shouldHeal).toBe(true);
    expect(heal.feedbackPrompt).toContain('a.ts:1 Crashes on empty input');

    respond = () => reply('approve', [{ ...blocking, severity: 'minor' }]);
    expect((await verify()).passed).toBe(true);
    expect(calls[1]!.prompt).toContain('Your previous findings');
    expect(calls[1]!.prompt).toContain('Crashes on empty input');
  });

  it('tries the next reviewer, then fails without asking the author to fix anything', async () => {
    commit('a.ts', 'export const a = 2;\n');
    respond = () => (calls.length === 1 ? { exitCode: 1, stderr: 'boom' } : reply('approve'));
    const passed = await verify();
    expect(passed.passed).toBe(true);
    expect(passed.runs[0]!.stdout).toMatch(/Skipped .*boom/);
    expect(calls).toHaveLength(2);

    respond = () => ({ output: 'Looks good to me' });
    const failed = await verify();
    expect(failed.passed).toBe(false);
    const heal = evaluateSelfHeal({
      pipelineId: 'p1', taskId: 't1', agentId: 'a1', currentModel: 'codex:gpt-6.3-astra',
      currentHealCount: 0, maxHealLoops: 3, failedRuns: failed.requiredFailed, workingDir: dir,
    });
    expect(heal).toMatchObject({ shouldHeal: false, thrashDetected: false });
    expect(heal.reason).toContain('AI review could not run');
  });

  it('discards the review if the reviewer touched the workspace', async () => {
    commit('a.ts', 'export const a = 2;\n');
    respond = () => {
      writeFileSync(join(dir, 'a.ts'), 'tampered');
      return reply('approve');
    };
    expect((await verify()).passed).toBe(false);
  });

  it('skips the paid review while a cheaper required gate fails', async () => {
    commit('a.ts', 'export const a = 2;\n');
    createVerificationGate({ pipelineId: 'p1', name: 'File', gateType: 'artifact_exists', command: 'missing.txt', sortOrder: 9 });
    expect((await verify()).passed).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('reviews the original change along with a supervisor fix', async () => {
    commit('a.ts', 'export const rejected = true;\n');
    addTask('fix', git('rev-parse', 'HEAD'));
    commit('b.ts', 'export const b = 1;\n');
    await verify('fix', { recoverySource: { taskId: 't1', taskName: 't1', stage: 0 } });
    expect(calls[0]!.prompt).toContain('+export const rejected = true');
    expect(calls[0]!.prompt).toContain('Do t1');
  });

  it('stops the reviewer when the run is aborted', async () => {
    commit('a.ts', 'export const a = 2;\n');
    const controller = new AbortController();
    respond = () => {
      controller.abort();
      return { exitCode: -1 };
    };
    await expect(verify('t1', { signal: controller.signal })).rejects.toThrow();
    expect(abort).toHaveBeenCalled();
  });

  it('needs a recorded base, passes an empty change, and stays out of final delivery', async () => {
    expect((await verify()).runs[0]!.stdout).toContain('No file changes');
    addTask('t2', null);
    expect((await verify('t2')).passed).toBe(false);
    expect(await runPipelineFinalGates('p1', dir)).toMatchObject({ passed: true, totalGates: 0 });
    expect(calls).toHaveLength(0);
  });

  it('leaves out the node_modules link that AgentFlow adds to worktrees', () => {
    commit('.gitignore', 'node_modules/\n');
    symlinkSync(tmpdir(), join(dir, 'node_modules'));
    expect(git('status', '--porcelain')).toContain('node_modules');
    expect(collectTaskChange(dir, git('rev-parse', 'HEAD')).files).toEqual([]);
  });

  it('names files that do not fit instead of dropping them', () => {
    commit('big.txt', 'x\n'.repeat(60_000));
    commit('b.ts', 'export const b = 1;\n');
    const change = collectTaskChange(dir, base);
    expect(change.omitted).toEqual(['big.txt']);
    expect(change.diff).toContain('+export const b = 1');
  });

  it('counts review cost in the budget alert', async () => {
    db.prepare("UPDATE pipelines SET budget_cap_usd = 1 WHERE id = 'p1'").run();
    const gate = createVerificationGate({ pipelineId: 'p1', name: 'Review', gateType: 'ai_review' });
    db.prepare("INSERT INTO gate_runs (id, gate_id, pipeline_id, task_id, status, created_at, cost_usd) VALUES ('g1', ?, 'p1', 't1', 'passed', 'now', 1.5)")
      .run(gate.id);
    const server = express().use(eventsRoutes).listen(0, '127.0.0.1');
    try {
      await new Promise((done) => server.once('listening', done));
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/attention`);
      expect(await res.text()).toContain('budget:p1');
    } finally {
      server.close();
    }
  });

  it('accepts only complete verdicts', () => {
    expect(parseReviewVerdict('')).toBeNull();
    expect(parseReviewVerdict('{"verdict":"lgtm"}')).toBeNull();
    expect(parseReviewVerdict('Done. {"verdict":"approve"}')).toEqual({ verdict: 'approve', summary: '', findings: [] });
  });

  it('falls back to a different model of the only provider', () => {
    db.prepare("INSERT INTO providers (id, label, color, bg, cli_command) VALUES ('claude', 'Claude', '', '', 'claude')").run();
    const insert = db.prepare("INSERT INTO models (id, provider, label, color, bg, cli_flag, enabled) VALUES (?, 'claude', ?, '', '', ?, 1)");
    insert.run('claude:opus', 'Opus', 'opus');
    insert.run('claude:sonnet', 'Sonnet', 'sonnet');
    for (const p of ['codex', 'gemini', 'antigravity']) {
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, 'false')").run(`provider_${p}_enabled`);
    }
    expect(selectReviewerModels('claude:opus')).toEqual(['claude:sonnet']);
  });

  it('is added by default only where nobody approves the work', () => {
    const types = (options: object) =>
      listPipelineGates(createPipeline({ name: 'P', workingDir: dir, ...options }).id).map((g) => g.gateType);
    expect(types({})).toEqual([]);
    expect(types({ autonomyMode: 'autopilot' })).toEqual(['ai_review']);
    expect(types({ autonomyMode: 'autopilot', gates: [{ name: 'R', gateType: 'ai_review', command: 'security' }] })).toEqual(['ai_review']);
    expect(types({ autonomyMode: 'autopilot', autoGates: false })).toEqual([]);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_review_gate', 'false')").run();
    expect(types({ autonomyMode: 'autopilot' })).toEqual([]);
  });

  it('withholds write access on the host and in the container', () => {
    const args = (cli: string, readOnly: 'host' | 'container') =>
      buildCliArgs(CLI_TEMPLATES[cli]!, 'p', { skipPermissions: false, readOnly }).join(' ');
    expect(args('claude', 'host')).toContain('--tools Read,Grep,Glob');
    expect(args('codex', 'host')).toContain('--sandbox read-only');
    for (const cli of ['claude', 'codex', 'gemini', 'antigravity']) {
      expect(args(cli, 'host')).not.toMatch(/dangerously|yolo/);
    }
    const container = buildAgentContainerArgs({ workingDir: dir, command: 'claude', cliArgs: [], readOnlyWorkspace: true });
    const mounts = container.filter((arg) => arg.startsWith('type=bind'));
    expect(mounts.length).toBeGreaterThan(0);
    expect(mounts.every((mount) => mount.endsWith(',readonly'))).toBe(true);
    expect(readFileSync(join(dir, 'a.ts'), 'utf-8')).toContain('a = 1');
  });
});
