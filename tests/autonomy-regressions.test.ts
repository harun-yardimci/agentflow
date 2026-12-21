import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTables } from '../server/db/schema.js';
import { seedDatabase } from '../server/db/seed.js';
import { CLIExecutor } from '../server/executor/cli-executor.js';
import * as agentContainer from '../server/executor/agent-container.js';
import * as sandbox from '../server/executor/docker-sandbox.js';
import { workerPool } from '../server/engine/worker-pool.js';
import { eventBus } from '../server/engine/event-bus.js';
import {
  claimDurableLease, recoverDurableQueue, startDurableQueueHeartbeat, stopDurableQueueHeartbeat,
} from '../server/engine/durable-queue.js';
import { enforcePipelineBudget } from '../server/engine/budget-guard.js';
import { evaluateSupervisorRecovery } from '../server/engine/director-service.js';
import { captureTaskCheckpoint, rollbackTaskToCheckpoint } from '../server/services/checkpoint-service.js';
import { getPipeline, recalcPipelineStatus, updatePipeline } from '../server/services/pipeline-service.js';
import { archiveTask, completeAndCascade } from '../server/services/task-service.js';
import { parseAutonomousPlanJson } from '../server/services/spec-planner-service.js';
import { parseReplanJson } from '../server/engine/dynamic-replanner.js';
import { createVerificationGate, runPipelineFinalGates } from '../server/engine/verification-runner.js';
import { stopAllPreviews, stopPreviewServer } from '../server/engine/preview-manager.js';
import {
  abortTask, pausePipeline, runAutonomousFinalDelivery, setupCascadeListener, startPipeline, steerTaskMidRun,
} from '../server/engine/pipeline-runner.js';

let db: Database.Database;
let dir: string;
vi.mock('../server/db/connection.js', () => ({ getDb: () => db, getDbPath: () => ':memory:' }));

const success = { output: 'OK', tokens: 2, exitCode: 0, durationMs: 5, stderr: '', artifacts: [] };
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
const state = (id = 'a') => db.prepare('SELECT status, verification_status, approval FROM tasks WHERE id = ?').get(id);
const pipeline = () => db.prepare('SELECT status FROM pipelines').pluck().get();
const idle = () => vi.waitFor(() => expect(workerPool.getStatus()).toMatchObject({ running: 0, queued: 0 }), { timeout: 12000 });
function initRepo() {
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.org');
  writeFileSync(join(dir, 'base.txt'), 'original');
  git('add', 'base.txt');
  git('commit', '-m', 'base');
}
function chain() {
  db.exec(`
    INSERT INTO tasks (id, pipeline_id, name, agent_id, stage, use_worktree)
    VALUES ('b','p','B','developer',1,0), ('c','p','C','developer',2,0);
    INSERT INTO task_deps (task_id, depends_on_task_id) VALUES ('b','a'), ('c','b');
  `);
}

setupCascadeListener();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'af-regression-'));
  db = new Database(':memory:');
  createTables(db);
  seedDatabase(db);
  db.prepare("INSERT INTO pipelines(id, name, created, working_dir, git_branch) VALUES ('p','Project','now',?,'main')").run(dir);
  db.exec("INSERT INTO tasks (id, pipeline_id, name, agent_id, use_worktree) VALUES ('a','p','A','developer',0)");
});
afterEach(() => {
  workerPool.abortAll();
  stopAllPreviews();
  vi.restoreAllMocks();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Docker agent authentication', () => {
  let home: string;
  const args = (command = 'codex', env: Record<string, string> = {}) =>
    sandbox.buildAgentContainerArgs({ workingDir: dir, command, cliArgs: [], env });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'af-test-login-'));
    vi.stubEnv('CODEX_HOME', home);
    vi.stubEnv('AGENTFLOW_DOCKER_CODEX_LOGIN', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('mounts only the login file read-only for Codex and keeps other CLI state in memory', () => {
    const file = join(home, 'auth.json');
    writeFileSync(file, 'test-secret');
    const run = args('codex', { CODEX_HOME: dir });
    expect(run.filter((arg) => arg.includes(home))).toEqual([
      `type=bind,source=${file},target=/run/codex/auth.json,readonly`,
    ]);
    expect(run).toContain('--pull=never');
    expect(run).toContain('CODEX_HOME=/run/codex');
    expect(run).toContainEqual(expect.stringMatching(/^\/run\/codex:rw,.*mode=0700$/));
    expect(run.join(' ')).not.toContain('test-secret');
    expect(args('claude').join(' ')).not.toContain(home);
    expect(sandbox.buildDockerRunArgs({ workingDir: dir, shellCommand: 'true' }).join(' ')).not.toContain(home);
  });

  it('does not accept opt-in from task variables or the settings API', () => {
    writeFileSync(join(home, 'auth.json'), 'test-secret');
    vi.stubEnv('AGENTFLOW_DOCKER_CODEX_LOGIN', undefined);
    db.exec("INSERT INTO settings(key,value) VALUES ('AGENTFLOW_DOCKER_CODEX_LOGIN','1')");
    expect(args('codex', { AGENTFLOW_DOCKER_CODEX_LOGIN: '1' }).join(' ')).not.toContain('auth.json');
  });

  it('limits Claude login delivery to stdin on the local default Claude image', () => {
    const options = {
      workingDir: dir, command: 'claude', cliArgs: ['-p', 'literal $HOME'], env: {},
      interactiveStdin: true, claudeLoginStdin: true,
    };
    const run = sandbox.buildAgentContainerArgs(options);
    expect(run.filter((arg) => arg === '-i')).toHaveLength(1);
    expect(run).toContain('--pull=never');
    expect(run).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(run.slice(-3)).toEqual(['claude', '-p', 'literal $HOME']);
    expect(run).toContainEqual(expect.stringContaining('read -r CLAUDE_CODE_OAUTH_TOKEN'));
    expect(() => sandbox.buildAgentContainerArgs({ ...options, command: 'codex' })).toThrow(/Claude CLI/);
    expect(() => sandbox.buildAgentContainerArgs({ ...options, config: { agentImage: 'other:latest' } }))
      .toThrow(/default AgentFlow sandbox image/);
    expect(args('claude', { AGENTFLOW_DOCKER_CLAUDE_LOGIN: '1' })).not.toContain('--entrypoint');
    expect(sandbox.buildDockerRunArgs({ workingDir: dir, shellCommand: 'true' }).join(' ')).not.toContain('CLAUDE');
  });

  it('rejects absent, empty and symlinked login files and custom images', () => {
    const file = join(home, 'auth.json');
    expect(() => args()).toThrow(/codex login/);
    writeFileSync(file, '');
    expect(() => args()).toThrow(/codex login/);
    rmSync(file);
    writeFileSync(join(home, 'other'), 'test-secret');
    symlinkSync(join(home, 'other'), file);
    expect(() => args()).toThrow(/codex login/);
    rmSync(file);
    writeFileSync(file, 'test-secret');
    db.exec("UPDATE settings SET value='custom:latest' WHERE key='agent_sandbox_image'");
    expect(() => args()).toThrow(/default AgentFlow sandbox image/);
  });

  it('prefers explicit API keys, scopes them to each CLI and keeps values out of argv', () => {
    const env = {
      OPENAI_API_KEY: 'openai-test', ANTHROPIC_API_KEY: 'anthropic-test',
      CLAUDE_CODE_OAUTH_TOKEN: 'claude-test', GEMINI_API_KEY: 'gemini-test', PRIVATE_VAR: 'other-test',
    };
    expect(sandbox.extractAllowedAgentSandboxEnv('codex', env)).toEqual({ CODEX_API_KEY: 'openai-test' });
    expect(sandbox.extractAllowedAgentSandboxEnv('codex', { ...env, CODEX_API_KEY: 'explicit' }))
      .toEqual({ CODEX_API_KEY: 'explicit' });
    expect(sandbox.extractAllowedAgentSandboxEnv('claude', env))
      .toEqual({ ANTHROPIC_API_KEY: 'anthropic-test', CLAUDE_CODE_OAUTH_TOKEN: 'claude-test' });
    expect(sandbox.extractAllowedAgentSandboxEnv('gemini', env)).toEqual({ GEMINI_API_KEY: 'gemini-test' });
    const run = args('codex', env);
    expect(run).toContain('CODEX_API_KEY');
    expect(run.join(' ')).not.toMatch(/auth\.json|ANTHROPIC|CLAUDE|GEMINI|PRIVATE_VAR/);
    for (const secret of Object.values(env)) expect(run.join(' ')).not.toContain(secret);
  });
});

describe('Workspace and execution boundaries', () => {
  it('refuses rollback after linked worktree cleanup without touching the primary checkout', () => {
    initRepo();
    const wt = join(dir, 'linked');
    git('worktree', 'add', '-b', 'task/a', wt, 'main');
    db.prepare('UPDATE tasks SET worktree_path = ?').run(wt);
    const cp = captureTaskCheckpoint({ pipelineId: 'p', taskId: 'a', label: 'before', workingDir: wt })!;
    git('worktree', 'remove', wt);
    db.exec('UPDATE tasks SET worktree_path = NULL');
    writeFileSync(join(dir, 'base.txt'), 'unsaved');
    expect(() => rollbackTaskToCheckpoint('a', cp.id)).toThrow(/workspace or branch changed/);
    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('unsaved');
    expect(git('diff', '--cached')).toBe('');
  });

  it('protects unsaved changes when the original checkpoint is in a shared checkout', () => {
    initRepo();
    const cp = captureTaskCheckpoint({ pipelineId: 'p', taskId: 'a', label: 'before', workingDir: dir })!;
    writeFileSync(join(dir, 'base.txt'), 'unsaved');
    expect(() => rollbackTaskToCheckpoint('a', cp.id)).toThrow(/uncommitted changes/);
    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('unsaved');
  });

  it('fails closed for unavailable Docker, missing image and invalid agent mounts', async () => {
    db.exec("INSERT OR REPLACE INTO settings(key,value) VALUES ('sandbox_enabled','true'),('agent_sandbox_enabled','true')");
    const status = { ...sandbox.getSandboxConfig(), codexAuth: 'disabled' as const, claudeAuth: 'disabled' as const, available: false, agentImageReady: false, dockerfilePresent: true, dockerVersion: null };
    const check = vi.spyOn(sandbox, 'getDockerSandboxStatus').mockResolvedValue(status);
    const input = { workingDir: dir, model: 'claude:sonnet', prompt: 'test', timeoutMs: 1000 };
    // No external CLI should be reachable even if the guard regresses.
    vi.stubEnv('PATH', dir);
    try {
      await expect(new CLIExecutor().execute(input)).rejects.toThrow(/requires Docker/);
      createVerificationGate({ pipelineId: 'p', name: 'host marker', gateType: 'command', command: 'echo hello > marker' });
      const result = await runPipelineFinalGates('p', dir);
      expect(result.failedGates[0]?.error).toContain('requires Docker');
      expect(existsSync(join(dir, 'marker'))).toBe(false);
      check.mockResolvedValue({ ...status, available: true });
      await expect(new CLIExecutor().execute(input)).rejects.toThrow(/image .* missing/);
      check.mockResolvedValue({ ...status, available: true, agentImageReady: true });
      vi.spyOn(sandbox, 'buildAgentContainerArgs').mockImplementation(() => { throw new Error('invalid mount'); });
      await expect(new CLIExecutor().execute(input)).rejects.toThrow('invalid mount');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([true, false])('registers the Docker agent before starting it (current run: %s)', async (current) => {
    db.exec(`
      INSERT OR REPLACE INTO settings(key,value) VALUES ('sandbox_enabled','true'),('agent_sandbox_enabled','true');
      INSERT INTO execution_runs(id, task_id, started_at, status, metadata_json)
      VALUES('run_test','a','now','running','{"other":true}');
      UPDATE tasks SET status='running', current_run_id='${current ? 'run_test' : 'run_new'}';
    `);
    vi.spyOn(sandbox, 'getDockerSandboxStatus').mockResolvedValue({
      ...sandbox.getSandboxConfig(), codexAuth: 'disabled', claudeAuth: 'disabled',
      available: true, agentImageReady: true, dockerfilePresent: true, dockerVersion: null,
    });
    const id = 'b'.repeat(64);
    const docker = join(dir, 'docker');
    const calls = join(dir, 'calls');
    writeFileSync(docker, `#!/bin/sh
echo "$@" >> "${calls}"
case "$1" in
  info) echo test-engine ;;
  create) echo ${id} ;;
  start) echo running ;;
  rm) exit 0 ;;
  *) exit 1 ;;
esac
`);
    chmodSync(docker, 0o700);
    vi.stubEnv('PATH', dir);
    try {
      let atStart;
      const result = new CLIExecutor().execute({
        runId: 'run_test', model: 'codex:gpt-6.2-sol', prompt: 'test', workingDir: dir,
        timeoutMs: 2000, env: { CODEX_API_KEY: 'dummy' },
      }, () => {
        atStart = JSON.parse(db.prepare('SELECT metadata_json FROM execution_runs').pluck().get() as string);
      });
      if (current) {
        expect((await result).exitCode).toBe(0);
        expect(atStart).toEqual({ other: true, agentContainer: { id, engineId: 'test-engine' } });
      } else {
        await expect(result).rejects.toThrow(/no longer current/);
        expect(readFileSync(calls, 'utf8')).toContain(`rm -f ${id}`);
      }
      const commands = readFileSync(calls, 'utf8');
      expect(commands).toContain('create --label io.agentflow.run=run_test');
      expect(commands.includes('start -a')).toBe(current);
      expect(commands).not.toContain('dummy');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['active', 'removing', 'missing', 'unavailable', 'still-running', 'foreign', 'peer', 'other-engine'])(
    'checks the previous Docker agent before crash recovery (%s)', async (scenario) => {
      const id = 'a'.repeat(64);
      const metadata = JSON.stringify({ agentContainer: { id, engineId: 'test-engine' } });
      db.prepare("INSERT INTO execution_runs(id, task_id, started_at, status, metadata_json) VALUES('run_old','a','now','running',?)")
        .run(metadata);
      expect(claimDurableLease('a', 'p', 'A')).toBe(true);
      db.exec("UPDATE tasks SET status='running', current_run_id='run_old'");
      if (scenario === 'active') {
        // On restart the dead local worker's lease is still fresh.
        vi.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
        });
      } else if (scenario !== 'peer') {
        db.exec("UPDATE durable_queue SET lease_owner='dead-host:123', heartbeat_at='2000-01-01'");
      }
      const docker = join(dir, 'docker');
      const removed = join(dir, 'removed');
      const calls = join(dir, 'calls');
      writeFileSync(docker, `#!/bin/sh
echo "$@" >> "${calls}"
case "$1 $2" in
  "info "*) echo ${scenario === 'other-engine' ? 'different' : 'test-engine'} ;;
  "container ls")
    [ "${scenario}" = unavailable ] && [ ! -e "${dir}/online" ] && exit 1
    [ "${scenario}" = missing ] && exit 0
    if [ "${scenario}" = removing ] && [ -e "${removed}" ] && [ ! -e "${removed}.done" ]; then
      echo done > "${removed}.done"
      echo "${id} run_old"
    elif [ ! -e "${removed}" ] || [ "${scenario}" = still-running ]; then
      echo "${id} ${scenario === 'foreign' ? 'wrong_run' : 'run_old'}"
    fi ;;
  "rm -f") [ "$3" = "${id}" ] || exit 2; echo removed > "${removed}"; if [ "${scenario}" = removing ]; then exit 1; fi ;;
  *) exit 3 ;;
esac
`);
      chmodSync(docker, 0o700);
      vi.stubEnv('PATH', dir);
      let removedBeforeResume = false;
      const resumed = vi.fn(() => {
        removedBeforeResume = existsSync(removed);
        return { started: ['a'] };
      });
      try {
        const report = await recoverDurableQueue({ startupMode: true, resumePipeline: resumed });
        const safe = ['active', 'removing', 'missing'].includes(scenario);
        expect(report.recoveredTasks).toBe(safe ? 1 : 0);
        expect(resumed).toHaveBeenCalledTimes(safe ? 1 : 0);
        expect(removedBeforeResume).toBe(scenario === 'active' || scenario === 'removing');
        expect(existsSync(removed)).toBe(['active', 'removing', 'still-running'].includes(scenario));
        expect(existsSync(calls)).toBe(scenario !== 'peer');
        expect(state()).toMatchObject({ status: safe ? 'queued' : 'running' });
        expect(db.prepare('SELECT status FROM execution_runs').pluck().get()).toBe(safe ? 'interrupted' : 'running');
        expect(db.prepare('SELECT status FROM durable_queue').pluck().get()).toBe(safe ? 'pending' : 'leased');
        if (scenario === 'unavailable') {
          writeFileSync(join(dir, 'online'), '');
          const retry = await recoverDurableQueue({ startupMode: false, resumePipeline: resumed });
          expect(retry).toMatchObject({ recoveredTasks: 1, expiredLeases: 1 });
          expect(removedBeforeResume).toBe(true);
          expect(resumed).toHaveBeenCalledTimes(1);
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('respects a fresh peer lease on startup, dispatch and cancellation', async () => {
    expect(claimDurableLease('a', 'p', 'A')).toBe(true);
    db.exec("UPDATE durable_queue SET lease_owner = 'peer:123'; UPDATE tasks SET status = 'running'");
    const report = await recoverDurableQueue({ startupMode: true });
    expect(report).toMatchObject({ expiredLeases: 0, recoveredTasks: 0 });
    const execute = vi.fn(async () => {});
    workerPool.enqueue({ taskId: 'a', pipelineId: 'p', taskName: 'A', execute });
    expect(execute).not.toHaveBeenCalled();
    expect(workerPool.isActive('a')).toBe(false);
    workerPool.abort('a');
    workerPool.abortPipeline('p');
    expect(db.prepare('SELECT status, lease_owner FROM durable_queue').get()).toEqual({ status: 'leased', lease_owner: 'peer:123' });
  });

  it('keeps archived run costs in the cap and dashboard', () => {
    db.exec(`UPDATE pipelines SET budget_cap_usd = 10;
      UPDATE tasks SET status = 'completed', cost_usd = 11;
      INSERT INTO execution_runs(id,task_id,started_at,status,cost_usd) VALUES ('r','a','now','completed',11)`);
    archiveTask('a');
    expect(enforcePipelineBudget('p')).toMatchObject({ allowed: false, status: { spentUsd: 11 } });
    expect(getPipeline('p').totalCostUsd).toBe(11);
  });
});

describe('Docker outage recovery', () => {
  const failure = { ...success, exitCode: 1, stderr: 'Reading additional input from stdin' };

  function sandboxStatus(available: boolean) {
    return {
      ...sandbox.getSandboxConfig(), codexAuth: 'disabled' as const, claudeAuth: 'disabled' as const,
      available, agentImageReady: available, dockerfilePresent: true, dockerVersion: null,
    };
  }

  beforeEach(() => {
    db.exec(`
      INSERT OR REPLACE INTO settings(key,value) VALUES ('agent_sandbox_enabled','true');
      UPDATE tasks SET model='codex:gpt-6.2-sol', auto_retry=1, max_retries=2, max_iterations=1;
    `);
  });

  function crashedDockerTask() {
    const container = { id: 'd'.repeat(64), engineId: 'original' };
    expect(claimDurableLease('a', 'p', 'A')).toBe(true);
    db.exec("INSERT INTO task_cycles(id,task_id,cycle_number,status,started_at) VALUES('cycle','a',1,'running','now')");
    db.prepare("INSERT INTO execution_runs(id,task_id,cycle_id,started_at,status,metadata_json) VALUES('old','a','cycle','now','running',?)")
      .run(JSON.stringify({ agentContainer: container }));
    db.exec(`
      UPDATE pipelines SET status='running';
      UPDATE tasks SET status='running', current_run_id='old', iteration=1;
    `);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('Dead worker'), { code: 'ESRCH' });
    });
    return container;
  }

  it('parks a dead worker on startup before Docker and resumes on the first healthy heartbeat', async () => {
    const container = crashedDockerTask();
    const check = vi.spyOn(sandbox, 'getDockerSandboxStatus').mockResolvedValue(sandboxStatus(false));
    const cleanup = vi.spyOn(agentContainer, 'removeInterruptedAgent').mockRejectedValue(new Error('Docker offline'));
    const resume = vi.fn(() => ({ started: ['a'] }));
    await recoverDurableQueue({ startupMode: true, resumePipeline: resume });
    expect(pipeline()).toBe('queued');
    expect(db.prepare('SELECT status,iteration,retry_count,current_run_id FROM tasks').get())
      .toEqual({ status: 'queued', iteration: 0, retry_count: 0, current_run_id: null });
    expect(db.prepare('SELECT status FROM execution_runs').pluck().get()).toBe('interrupted');
    expect(db.prepare('SELECT status FROM task_cycles').pluck().get()).toBe('queued');
    expect(db.prepare('SELECT status,docker_wait_run_id,lease_owner,heartbeat_at FROM durable_queue').get())
      .toEqual({ status: 'pending', docker_wait_run_id: 'old', lease_owner: null, heartbeat_at: null });
    expect(claimDurableLease('a')).toBe(false);
    expect(startPipeline('p').blocked).toContain('Docker');

    // A second restart during the outage must preserve the same wait and budget.
    await recoverDurableQueue({ startupMode: true, resumePipeline: resume });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      startDurableQueueHeartbeat(() => [], resume);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(resume).not.toHaveBeenCalled();
      check.mockResolvedValue(sandboxStatus(true));
      cleanup.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(cleanup).toHaveBeenLastCalledWith('old', container, expect.any(Function));
      expect(resume).toHaveBeenCalledExactlyOnceWith('p');
      expect(claimDurableLease('a')).toBe(true);
    } finally {
      stopDurableQueueHeartbeat();
      vi.useRealTimers();
    }
  });

  it.each(['owner changed', 'healthy engine', 'exhausted'])('does not park an unsafe lease (%s)', async scenario => {
    crashedDockerTask();
    if (scenario === 'exhausted') db.exec('UPDATE durable_queue SET attempts = max_attempts');
    vi.spyOn(agentContainer, 'removeInterruptedAgent').mockRejectedValue(new Error('Cannot confirm previous agent'));
    vi.spyOn(sandbox, 'getDockerSandboxStatus').mockImplementation(async () => {
      if (scenario === 'owner changed') db.exec("UPDATE durable_queue SET lease_owner='peer:123'");
      return sandboxStatus(scenario === 'healthy engine');
    });
    const resume = vi.fn(() => ({ started: ['a'] }));
    await recoverDurableQueue({ startupMode: true, resumePipeline: resume });
    expect(resume).not.toHaveBeenCalled();
    expect(db.prepare('SELECT status,docker_wait_run_id FROM durable_queue').get())
      .toEqual({ status: 'leased', docker_wait_run_id: null });
    expect(db.prepare('SELECT status,iteration FROM tasks').get()).toEqual({ status: 'running', iteration: 1 });
  });

  it('preserves the iteration of a completed run awaiting verification on restart', async () => {
    crashedDockerTask();
    db.exec("UPDATE execution_runs SET status='completed'");
    await recoverDurableQueue({ startupMode: true, autoResume: false });
    expect(db.prepare('SELECT status,iteration FROM tasks').get()).toEqual({ status: 'queued', iteration: 1 });
  });

  it.each([false, true])('refunds only the interrupted iteration at the task limit (Docker online: %s)', async online => {
    crashedDockerTask();
    db.exec('UPDATE tasks SET iteration=3, max_iterations=3, retry_count=1');
    const check = vi.spyOn(sandbox, 'getDockerSandboxStatus').mockResolvedValue(sandboxStatus(online));
    const cleanup = vi.spyOn(agentContainer, 'removeInterruptedAgent').mockResolvedValue(undefined);
    if (!online) cleanup.mockRejectedValueOnce(new Error('Docker offline'));
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValue(success);
    await recoverDurableQueue({ startupMode: true, autoResume: false });
    expect(db.prepare('SELECT iteration,retry_count FROM tasks').get()).toEqual({ iteration: 2, retry_count: 1 });
    check.mockResolvedValue(sandboxStatus(true));
    await recoverDurableQueue({ resumePipeline: startPipeline });
    await idle();
    expect(cli).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT status,iteration FROM tasks').get()).toEqual({ status: 'completed', iteration: 3 });
    expect(db.prepare('SELECT status,attempts FROM durable_queue').all()).toEqual([{ status: 'completed', attempts: 2 }]);
  });

  it.each(['exit', 'startup'])('keeps an interrupted job pending without spending retries (%s)', async (phase) => {
    const check = vi.spyOn(sandbox, 'getDockerSandboxStatus').mockResolvedValue(sandboxStatus(false));
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValue(success);
    if (phase === 'exit') cli.mockResolvedValueOnce(failure);
    else cli.mockRejectedValueOnce(new Error('Agent sandbox requires Docker: offline'));
    startPipeline('p');
    await idle();
    expect(db.prepare('SELECT status,retry_count,iteration FROM tasks').get())
      .toEqual({ status: 'queued', retry_count: 0, iteration: 0 });
    expect(db.prepare('SELECT status FROM execution_runs').pluck().all()).toEqual(['interrupted']);
    expect(db.prepare('SELECT status,lease_owner FROM durable_queue').all()).toEqual([{ status: 'pending', lease_owner: null }]);
    expect(db.prepare("SELECT count(*) FROM events WHERE event_type IN ('task:auto_retry','task:failed')").pluck().get()).toBe(0);
    const resume = vi.fn(startPipeline);
    await recoverDurableQueue({ startupMode: true, resumePipeline: resume });
    expect(resume).not.toHaveBeenCalled();
    expect(claimDurableLease('a')).toBe(false);
    expect(startPipeline('p')).toMatchObject({ started: [], blocked: expect.stringContaining('Docker') });
    expect(cli).toHaveBeenCalledTimes(1);

    check.mockResolvedValue(sandboxStatus(true));
    const report = await recoverDurableQueue({ resumePipeline: resume });
    await idle();
    expect(report.resumedTaskIds).toEqual(['a']);
    expect(check).toHaveBeenCalledWith(true);
    expect(cli).toHaveBeenCalledTimes(2);
    expect(db.prepare('SELECT status,attempts FROM durable_queue').all()).toEqual([{ status: 'completed', attempts: 2 }]);
    expect(state()).toMatchObject({ status: 'completed' });
  });

  it('does not resume after pause while the engine is unavailable', async () => {
    const check = vi.spyOn(sandbox, 'getDockerSandboxStatus').mockResolvedValue(sandboxStatus(false));
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValue(failure);
    startPipeline('p');
    await idle();
    pausePipeline('p');
    check.mockResolvedValue(sandboxStatus(true));
    await recoverDurableQueue({ resumePipeline: startPipeline });
    expect(pipeline()).toBe('paused');
    expect(cli).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT status FROM durable_queue').pluck().all()).toEqual(['cancelled']);
  });

  it('polls without stale leases and fences the previous container before automatic resume', async () => {
    const check = vi.spyOn(sandbox, 'getDockerSandboxStatus').mockResolvedValue(sandboxStatus(false));
    const container = { id: 'c'.repeat(64), engineId: 'original' };
    const cleanup = vi.spyOn(agentContainer, 'removeInterruptedAgent')
      .mockRejectedValueOnce(new Error('Previous Docker agent still present'))
      .mockResolvedValue(undefined);
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockImplementation(async input => {
      db.prepare('UPDATE execution_runs SET metadata_json = ? WHERE id = ?')
        .run(JSON.stringify({ agentContainer: container }), input.runId);
      return { ...failure, exitCode: 125 };
    });
    startPipeline('p');
    await idle();
    // Checking Docker must not dispatch unrelated jobs that are already pending.
    db.exec(`
      INSERT INTO pipelines(id,name,created) VALUES('other','Other','now');
      INSERT INTO tasks(id,pipeline_id,name,agent_id) VALUES('b','other','B','developer');
      INSERT INTO durable_queue(id,task_id,pipeline_id,status,available_at,created_at,updated_at)
      VALUES('q_other','b','other','pending','now','now','now');
    `);
    const resume = vi.fn(() => ({ started: ['a'] }));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      startDurableQueueHeartbeat(() => [], resume);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(cleanup).not.toHaveBeenCalled();
      check.mockResolvedValue(sandboxStatus(true));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(cleanup).toHaveBeenCalledWith(cli.mock.calls[0][0].runId, container, expect.any(Function));
      expect(resume).not.toHaveBeenCalled();
      expect(claimDurableLease('a')).toBe(false);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(resume).toHaveBeenCalledExactlyOnceWith('p');
      expect(claimDurableLease('a')).toBe(true);
    } finally {
      stopDurableQueueHeartbeat();
      vi.useRealTimers();
    }
  });

  it('keeps ordinary task retries when the engine is reachable and records each outcome', async () => {
    db.exec('UPDATE tasks SET max_iterations=4');
    vi.spyOn(sandbox, 'getDockerSandboxStatus').mockResolvedValue(sandboxStatus(true));
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValueOnce(failure).mockResolvedValue(success);
    startPipeline('p');
    await idle();
    expect(cli).toHaveBeenCalledTimes(2);
    expect(db.prepare('SELECT status FROM durable_queue ORDER BY rowid').pluck().all()).toEqual(['failed', 'completed']);
    expect(state()).toMatchObject({ status: 'completed' });
  });

  it('records a durable failure when a CLI fails on a healthy engine without throwing', async () => {
    db.exec("UPDATE tasks SET auto_retry=0");
    vi.spyOn(sandbox, 'getDockerSandboxStatus').mockResolvedValue(sandboxStatus(true));
    vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValue({ ...failure, exitCode: 125 });
    startPipeline('p');
    await idle();
    expect(state()).toMatchObject({ status: 'failed' });
    expect(db.prepare('SELECT status FROM durable_queue').pluck().all()).toEqual(['failed']);
  });
});

describe('Real worker lifecycle with a stub CLI', () => {
  it.each([true, false])('rebuilds Claude context only for disposable agent containers (Docker: %s)', async (docker) => {
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('agent_sandbox_enabled',?)").run(String(docker));
    db.exec("UPDATE tasks SET model='claude:haiku', input='Calculate the fee', max_heal_loops=1");
    createVerificationGate({ pipelineId: 'p', taskId: 'a', name: 'Fee contract', gateType: 'artifact_exists', command: 'fee.txt' });
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute')
      .mockResolvedValueOnce({ ...success, sessionId: 'initial-claude-session' })
      .mockImplementationOnce(async () => {
        writeFileSync(join(dir, 'fee.txt'), 'fixed');
        return success;
      });
    startPipeline('p');
    await idle();
    expect(cli).toHaveBeenCalledTimes(2);
    const retry = cli.mock.calls[1][0];
    expect(retry.resumeSessionId).toBe(docker ? undefined : 'initial-claude-session');
    expect(retry.prompt).toContain('Failed Gate: Fee contract');
    if (docker) expect(retry.prompt).toContain('Calculate the fee');
    expect(state()).toMatchObject({ status: 'completed', verification_status: 'passed' });
  });

  it.each([true, false])('verifies the source in the Supervisor worktree before releasing dependents (fixed: %s)', async (fixed) => {
    initRepo();
    const wt = join(dir, 'source');
    git('worktree', 'add', '-b', 'task/a', wt, 'main');
    db.exec(`
      UPDATE pipelines SET autonomy_mode='autopilot';
      UPDATE settings SET value='false' WHERE key='dynamic_replanning';
      INSERT INTO tasks(id,pipeline_id,name,agent_id,stage,use_worktree) VALUES('b','p','B','developer',1,0);
      INSERT INTO task_deps(task_id,depends_on_task_id) VALUES('b','a');
    `);
    db.prepare("UPDATE tasks SET status='failed', verification_status='healing', use_worktree=1, worktree_path=? WHERE id='a'").run(wt);
    const { recoveryTaskId } = evaluateSupervisorRecovery('p', 'a', 'CLI failed', { autoStart: false });
    db.prepare('UPDATE tasks SET max_heal_loops=0 WHERE id=?').run(recoveryTaskId);
    const gate = createVerificationGate({ pipelineId: 'p', taskId: 'a', name: 'Source contract', gateType: 'artifact_exists', command: 'fixed.txt' });
    const shared = createVerificationGate({ pipelineId: 'p', stageIndex: 0, name: 'Shared', gateType: 'artifact_exists', command: 'base.txt' });
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockImplementation(async ({ workingDir }) => {
      if (fixed && workingDir === wt) {
        writeFileSync(join(wt, 'fixed.txt'), 'recovered');
        git('-C', wt, 'add', 'fixed.txt');
        git('-C', wt, 'commit', '-m', 'recover');
      }
      return success;
    });
    startPipeline('p');
    await idle();
    expect(db.prepare('SELECT task_id, status FROM gate_runs WHERE gate_id=?').all(gate.id))
      .toEqual([{ task_id: 'a', status: fixed ? 'passed' : 'failed' }]);
    expect(db.prepare('SELECT COUNT(*) FROM gate_runs WHERE gate_id=?').pluck().get(shared.id)).toBe(1);
    expect(state()).toMatchObject({ status: fixed ? 'completed' : 'failed', verification_status: fixed ? 'passed' : 'failed' });
    expect(state('b')).toMatchObject({ status: fixed ? 'completed' : 'queued' });
    expect(cli).toHaveBeenCalledTimes(fixed ? 2 : 1);
    expect(pipeline()).toBe(fixed ? 'completed' : 'blocked');
  }, 20000);

  it('feeds a failed source check back to the Supervisor and retries in the shared checkout', async () => {
    initRepo();
    db.exec("UPDATE pipelines SET autonomy_mode='autopilot'; UPDATE tasks SET status='failed'");
    const { recoveryTaskId } = evaluateSupervisorRecovery('p', 'a', 'CLI failed', { autoStart: false });
    createVerificationGate({ pipelineId: 'p', taskId: 'a', name: 'Source contract', gateType: 'artifact_exists', command: 'fixed.txt' });
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValueOnce(success)
      .mockImplementationOnce(async ({ workingDir }) => {
        writeFileSync(join(workingDir, 'fixed.txt'), 'fixed');
        return success;
      });
    startPipeline('p');
    await idle();
    expect(cli.mock.calls.map(([input]) => input.workingDir)).toEqual([dir, dir]);
    expect(cli.mock.calls[1][0].prompt).toContain('Failed Gate: Source contract');
    expect(db.prepare(`
      SELECT g.status, r.task_id AS fixer FROM gate_runs g JOIN execution_runs r ON g.run_id=r.id
      WHERE g.task_id='a' ORDER BY g.rowid
    `).all()).toEqual([{ status: 'failed', fixer: recoveryTaskId }, { status: 'passed', fixer: recoveryTaskId }]);
    expect(state()).toMatchObject({ status: 'completed', verification_status: 'passed' });
    expect(pipeline()).toBe('completed');
  }, 20000);

  it.each(['abort', 'pause', 'steer'])('honors %s during verification and discards the old result', async (action) => {
    chain();
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValue(success);
    createVerificationGate({ pipelineId: 'p', taskId: 'a', gateType: 'command', name: 'delay', command: 'sleep 0.2' });
    const started = new Promise<void>((resolve) => eventBus.once('gate:started', () => resolve()));
    startPipeline('p');
    await started;
    if (action === 'abort') abortTask('a');
    if (action === 'pause') pausePipeline('p');
    if (action === 'steer') steerTaskMidRun('a', 'change direction');
    await idle();
    if (action === 'steer') {
      expect(cli.mock.calls[1]?.[0].prompt).toContain('change direction');
      expect(state('c')).toMatchObject({ status: 'completed' });
    } else {
      expect(cli).toHaveBeenCalledTimes(1);
      expect(state('a')).toMatchObject({ status: action === 'abort' ? 'blocked' : 'queued', verification_status: 'none' });
      expect(state('b')).toMatchObject({ status: 'queued' });
      expect(pipeline()).toBe(action === 'abort' ? 'blocked' : 'paused');
    }
    expect(db.prepare("SELECT COUNT(*) FROM gate_runs WHERE task_id = 'a'").pluck().get()).toBe(action === 'steer' ? 1 : 0);
  });

  it.each([true, false])('strict scope checks the original cycle baseline on retry (revert = %s)', async (revert) => {
    initRepo();
    db.exec(`UPDATE settings SET value = 'strict' WHERE key = 'scope_enforcement';
      UPDATE tasks SET owned_paths_json = '["src/"]', max_heal_loops = 1`);
    let count = 0;
    vi.spyOn(CLIExecutor.prototype, 'execute').mockImplementation(async () => {
      count++;
      if (count === 1 || revert) {
        writeFileSync(join(dir, 'base.txt'), count === 1 ? 'outside' : 'original');
        git('commit', '-am', 'edit');
      }
      return success;
    });
    startPipeline('p');
    await idle();
    expect(count).toBe(2);
    expect(state()).toMatchObject({ status: revert ? 'completed' : 'blocked' });
  });

  it('holds work already waiting for a worker when the operator enables supervision', async () => {
    db.exec(`UPDATE pipelines SET autonomy_mode='autopilot';
      UPDATE settings SET value = '1' WHERE key = 'max_parallel_tasks';
      INSERT INTO tasks(id,pipeline_id,name,agent_id,use_worktree) VALUES ('b','p','B','developer',0)`);
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValue(success);
    startPipeline('p');
    expect(workerPool.getStatus().queued).toBe(1);
    updatePipeline('p', { autonomyMode: 'supervised' });
    await idle();
    expect(cli).toHaveBeenCalledTimes(1);
    expect(state('b')).toMatchObject({ status: 'awaiting_approval' });
  });

  it('applies a switch to supervised to existing tasks and keeps explicit approvals', () => {
    chain();
    db.exec("UPDATE pipelines SET autonomy_mode='autopilot'; UPDATE tasks SET approval='manual' WHERE id='c'");
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValue(success);
    updatePipeline('p', { autonomyMode: 'supervised' });
    expect(startPipeline('p')).toMatchObject({ started: [], pending: ['a'] });
    expect(state('b')).toMatchObject({ approval: 'manual' });
    expect(cli).not.toHaveBeenCalled();
    updatePipeline('p', { autonomyMode: 'autopilot' });
    expect(state('b')).toMatchObject({ approval: 'auto' });
    expect(state('c')).toMatchObject({ approval: 'manual' });
  });
});

describe('Planning and autonomous delivery', () => {
  it.each([1, 3])('keeps the pipeline running when two tasks unblock the next stage (workers: %i)', async (workers) => {
    initRepo();
    db.exec(`
      UPDATE pipelines SET autonomy_mode='autopilot';
      UPDATE settings SET value='${workers}' WHERE key='max_parallel_tasks';
      UPDATE settings SET value='false' WHERE key='dynamic_replanning';
      INSERT INTO tasks (id, pipeline_id, name, agent_id, stage, use_worktree)
      VALUES ('b','p','B','developer',0,0), ('c','p','C','developer',1,0);
      INSERT INTO task_deps (task_id, depends_on_task_id) VALUES ('c','a'), ('c','b');
    `);
    const starts: Array<{ id: string; status: string }> = [];
    const capture = ({ taskId }: { taskId: string }) => {
      starts.push({ id: taskId, status: getPipeline('p').status });
    };
    eventBus.on('task:started', capture);
    vi.spyOn(CLIExecutor.prototype, 'execute').mockResolvedValue(success);
    try {
      startPipeline('p');
      await idle();
    } finally {
      eventBus.off('task:started', capture);
    }
    expect(starts).toHaveLength(3);
    expect(starts.at(-1)).toEqual({ id: 'c', status: 'running' });
    expect(starts.every((start) => start.status === 'running')).toBe(true);
    expect(db.prepare("SELECT json_extract(payload, '$.status') FROM events WHERE event_type='pipeline:stage_advanced' ORDER BY rowid").pluck().all())
      .toEqual(['running', 'running']);
    expect(pipeline()).toBe('completed');
  }, 20000);

  it('unwraps structured planner results and rejects error or empty envelopes', () => {
    const plan = JSON.stringify({ specMarkdown: '# Project', tasks: [{ name: 'A', prompt: 'implement' }] });
    const replan = JSON.stringify({ summary: 'skip B', cancelTaskIds: ['b'] });
    for (const wrap of [
      (result: string) => JSON.stringify({ type: 'result', result }),
      (response: string) => JSON.stringify({ session_id: 'id', response }),
      (text: string) => [
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
        JSON.stringify({ type: 'turn.completed' }),
      ].join('\n'),
    ]) {
      expect(parseAutonomousPlanJson(wrap(plan)).tasks[0]?.name).toBe('A');
      expect(parseReplanJson(wrap(replan))?.cancelTaskIds).toEqual(['b']);
    }
    expect(parseReplanJson('{"type":"result"}')).toBeNull();
    expect(parseReplanJson(JSON.stringify({ type: 'result', result: replan, is_error: true }))).toBeNull();
  });

  it('dispatches C after a replan skips B in the chain A → B → C', async () => {
    chain();
    initRepo();
    db.exec("UPDATE pipelines SET autonomy_mode = 'autopilot'");
    const cli = vi.spyOn(CLIExecutor.prototype, 'execute').mockImplementation(async ({ prompt }) =>
      prompt.includes('Dynamic Architect Re-Planner')
        ? { ...success, output: JSON.stringify({ type: 'result', result: '{"cancelTaskIds":["b"]}' }) }
        : success);
    startPipeline('p');
    await idle();
    expect(cli).toHaveBeenCalledTimes(3);
    expect(state('b')).toMatchObject({ status: 'skipped' });
    expect(state('c')).toMatchObject({ status: 'completed' });
    expect(pipeline()).toBe('completed');
  }, 20000);

  it('still verifies delivery when a replan skips the last remaining task', async () => {
    initRepo();
    db.exec(`
      UPDATE pipelines SET autonomy_mode='autopilot';
      INSERT INTO tasks (id, pipeline_id, name, agent_id, stage, use_worktree)
      VALUES ('b','p','B','developer',1,0);
      INSERT INTO task_deps (task_id, depends_on_task_id) VALUES ('b','a');
    `);
    vi.spyOn(CLIExecutor.prototype, 'execute').mockImplementation(async ({ prompt }) =>
      prompt.includes('Dynamic Architect Re-Planner')
        ? { ...success, output: '{"cancelTaskIds":["b"]}' }
        : success);
    startPipeline('p');
    await idle();
    expect(state('b')).toMatchObject({ status: 'skipped' });
    expect(db.prepare("SELECT json_extract(payload, '$.status') FROM events WHERE event_type='pipeline:stage_advanced'").pluck().all())
      .toEqual(['running']);
    expect(db.prepare("SELECT COUNT(*) FROM events WHERE event_type='factory:delivered'").pluck().get()).toBe(1);
    expect(pipeline()).toBe('completed');
  }, 20000);

  it.each([true, false])('publishes no early completion before final verification (passes: %s)', async (passes) => {
    initRepo();
    db.exec(`
      UPDATE pipelines SET autonomy_mode='autopilot';
      CREATE TEMP TABLE transitions (status TEXT, delivery TEXT);
      CREATE TEMP TRIGGER track_status AFTER UPDATE OF status, delivery_status ON pipelines
      WHEN OLD.status IS NOT NEW.status OR OLD.delivery_status IS NOT NEW.delivery_status
      BEGIN INSERT INTO transitions VALUES (NEW.status, NEW.delivery_status); END;
    `);
    vi.spyOn(CLIExecutor.prototype, 'execute').mockImplementation(async () => {
      // Only the task workspace contains this uncommitted artifact.
      writeFileSync(join(dir, 'local.txt'), 'task only');
      return success;
    });
    createVerificationGate({
      pipelineId: 'p', name: 'artifact', gateType: 'artifact_exists', command: passes ? 'base.txt' : 'local.txt',
    });
    const delivered = new Promise<boolean>((resolve) => eventBus.once('factory:delivered', (e) => resolve(e.finalGatesPassed)));
    startPipeline('p');
    expect(await delivered).toBe(passes);
    await idle();
    expect(state()).toMatchObject({ status: 'completed', verification_status: 'passed' });
    const transitions = db.prepare('SELECT status, delivery FROM transitions ORDER BY rowid').all();
    expect(transitions.slice(-2)).toEqual([
      { status: 'running', delivery: 'verifying' },
      passes ? { status: 'completed', delivery: null } : { status: 'blocked', delivery: 'failed' },
    ]);
    expect(transitions.slice(0, -1)).not.toContainEqual(expect.objectContaining({ status: 'completed' }));
    expect(db.prepare("SELECT json_extract(payload, '$.status') FROM events WHERE event_type='pipeline:stage_advanced'").pluck().all())
      .toEqual(['running']);
    expect(db.prepare("SELECT COUNT(*) FROM events WHERE event_type='pipeline:completed'").pluck().get()).toBe(passes ? 1 : 0);
  }, 20000);

  it('blocks delivery and suppresses the completed notification when a required final gate fails', async () => {
    initRepo();
    db.exec("UPDATE pipelines SET autonomy_mode='autopilot', status='running'");
    completeAndCascade('a', 'ok', '1s', 0, { awaitFinalDelivery: true });
    recalcPipelineStatus('p');
    expect(pipeline()).toBe('running');
    createVerificationGate({ pipelineId: 'p', name: 'required', gateType: 'artifact_exists', command: 'missing.txt' });
    const delivered = new Promise<boolean>((resolve) => eventBus.once('factory:delivered', (e) => resolve(e.finalGatesPassed)));
    eventBus.emit('task:completed', {
      pipelineId: 'p', taskId: 'a', taskName: 'A', status: 'completed', output: 'ok', tokens: 0, durationMs: 5,
    });
    expect(pipeline()).toBe('running');
    expect(await delivered).toBe(false);
    recalcPipelineStatus('p');
    expect(pipeline()).toBe('blocked');
    expect(db.prepare("SELECT COUNT(*) FROM events WHERE event_type='pipeline:completed'").pluck().get()).toBe(0);
    db.exec("UPDATE verification_gates SET command='base.txt'");
    const retried = new Promise<boolean>((resolve) => eventBus.once('factory:delivered', (e) => resolve(e.finalGatesPassed)));
    expect(startPipeline('p').started).toEqual([]);
    expect(await retried).toBe(true);
    expect(pipeline()).toBe('completed');
  }, 20000);

  it('does not report success for a missing delivery workspace', async () => {
    db.exec("UPDATE pipelines SET status='completed', working_dir=working_dir||'/missing'; UPDATE tasks SET status='completed'");
    const result = await runAutonomousFinalDelivery('p');
    expect(result.finalGatesPassed).toBe(false);
    expect(pipeline()).toBe('blocked');
  });

  it('serves the verified merge commit and releases its worktree when preview stops', async () => {
    initRepo();
    git('checkout', '-b', 'task/a');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { preview: 'node preview.cjs' } }));
    writeFileSync(join(dir, 'preview.cjs'), `
      require('node:http').createServer((_req,res) => res.end(require('node:fs').readFileSync('built.txt')))
        .listen(Number(process.env.PORT), '127.0.0.1');
    `);
    writeFileSync(join(dir, 'base.txt'), 'integrated');
    git('add', '-A');
    git('commit', '-m', 'app');
    git('checkout', 'main');
    db.exec("UPDATE pipelines SET status='completed', autonomy_mode='autopilot'; UPDATE tasks SET status='completed'");
    createVerificationGate({ pipelineId: 'p', name: 'preview exists', gateType: 'artifact_exists', command: 'preview.cjs' });
    createVerificationGate({ pipelineId: 'p', name: 'build', gateType: 'command', command: 'cp base.txt built.txt' });
    const result = await runAutonomousFinalDelivery('p');
    expect(result.previewHealthy).toBe(true);
    expect(await (await fetch(result.previewUrl!)).text()).toBe('integrated');
    expect(readFileSync(join(dir, 'base.txt'), 'utf8')).toBe('original');
    expect(git('worktree', 'list')).toContain('delivery-p');
    expect(db.prepare("SELECT COUNT(*) FROM events WHERE event_type='pipeline:completed'").pluck().get()).toBe(1);
    stopPreviewServer('p');
    expect(git('worktree', 'list')).not.toContain('delivery-p');
  }, 20000);
});
