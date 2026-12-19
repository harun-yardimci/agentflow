import { execFile } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { eventBus } from '../engine/event-bus.js';
import {
  getModelPerformanceStats,
  recordModelOutcome,
  selectAdaptiveModel,
  selectFailoverModel,
  type ModelPerformanceStat,
} from '../engine/model-router.js';
import { createExecutor } from '../executor/index.js';
import {
  getDockerSandboxStatus,
  getSandboxConfig,
  runCommandInDockerSandbox,
} from '../executor/docker-sandbox.js';
import { evaluateTaskPolicy, listGuardrailPolicies, type GuardrailPolicy } from '../safety/policy-engine.js';
import { fileMatchesOwnedPaths, pathsOverlap } from '../engine/scope-guard.js';
import { parseReplanJson } from '../engine/dynamic-replanner.js';
import { extractSpecE2ePlan } from '../engine/worktree-e2e-runner.js';
import { rankDocumentsBm25 } from '../lib/bm25.js';

const execFileAsync = promisify(execFile);

export interface EvalCaseResult {
  id: string;
  category: string;
  name: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}

export interface EvalRunRecord {
  id: string;
  suiteName: string;
  status: string;
  totalCases: number;
  passedCases: number;
  passAt1: number;
  avgDurationMs: number;
  totalCostUsd: number;
  cases: EvalCaseResult[];
  createdAt: string;
}

export interface BlueprintEvalStat {
  blueprintId: string;
  factoryCount: number;
  completedFactories: number;
  totalTasks: number;
  completedTasks: number;
  avgCostUsd: number;
  totalHealLoops: number;
}

export interface FactoryEvalScorecard {
  windowDays: number;
  summary: {
    totalTrackedRuns: number;
    globalPassAt1: number;
    overallPassRate: number;
    selfHealRecoveryRate: number;
    totalFailovers: number;
    totalScopeViolations: number;
    totalReplans: number;
  };
  models: ModelPerformanceStat[];
  blueprints: BlueprintEvalStat[];
  recentEvalRuns: EvalRunRecord[];
}

interface EvalRunRow {
  id: string;
  suite_name: string;
  status: string;
  total_cases: number;
  passed_cases: number;
  pass_at_1: number;
  avg_duration_ms: number;
  total_cost_usd: number;
  summary_json: string;
  created_at: string;
}

function toEvalRun(row: EvalRunRow): EvalRunRecord {
  let cases: EvalCaseResult[] = [];
  try {
    const parsed = JSON.parse(row.summary_json || '{}') as { cases?: unknown };
    if (Array.isArray(parsed.cases)) {
      cases = parsed.cases as EvalCaseResult[];
    }
  } catch { /* ignore */ }

  return {
    id: row.id,
    suiteName: row.suite_name,
    status: row.status,
    totalCases: row.total_cases,
    passedCases: row.passed_cases,
    passAt1: row.pass_at_1,
    avgDurationMs: row.avg_duration_ms,
    totalCostUsd: row.total_cost_usd,
    cases,
    createdAt: row.created_at,
  };
}

export function listEvalRuns(limit = 15): EvalRunRecord[] {
  try {
    const db = getDb();
    const rows = db
      .prepare('SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as EvalRunRow[];
    return rows.map(toEvalRun);
  } catch {
    return [];
  }
}

/**
 * Aggregate empirical factory engineering KPIs across models, blueprints, self-healing,
 * cross-provider failovers, scope audits, and dynamic replans.
 */
export function getFactoryEvalScorecard(windowDays = 30): FactoryEvalScorecard {
  const db = getDb();
  const models = getModelPerformanceStats(windowDays);

  const totalTrackedRuns = models.reduce((s, m) => s + m.totalRuns, 0);
  const totalPassFirst = models.reduce((s, m) => s + m.passFirstTry, 0);
  const totalPassHeal = models.reduce((s, m) => s + m.passAfterHeal, 0);
  const totalFailures = models.reduce((s, m) => s + m.failures, 0);

  const globalPassAt1 = totalTrackedRuns > 0
    ? Math.round((totalPassFirst / totalTrackedRuns) * 1000) / 10
    : 0;
  const overallPassRate = totalTrackedRuns > 0
    ? Math.round(((totalPassFirst + totalPassHeal) / totalTrackedRuns) * 1000) / 10
    : 0;
  const healDenominator = totalPassHeal + totalFailures;
  const selfHealRecoveryRate = healDenominator > 0
    ? Math.round((totalPassHeal / healDenominator) * 1000) / 10
    : 0;

  let totalFailovers = 0;
  let totalScopeViolations = 0;
  let totalReplans = 0;
  try {
    const cutoff = new Date(Date.now() - windowDays * 86_400_000).toISOString();
    totalFailovers = (
      db.prepare("SELECT COUNT(*) AS c FROM events WHERE event_type = 'model:failover' AND created_at >= ?")
        .get(cutoff) as { c: number }
    ).c;
    totalScopeViolations = (
      db.prepare("SELECT COUNT(*) AS c FROM events WHERE event_type = 'scope:violation' AND created_at >= ?")
        .get(cutoff) as { c: number }
    ).c;
    totalReplans = (
      db.prepare('SELECT COUNT(*) AS c FROM replan_history WHERE created_at >= ?')
        .get(cutoff) as { c: number }
    ).c;
  } catch { /* ignore */ }

  let blueprints: BlueprintEvalStat[] = [];
  try {
    const bpRows = db.prepare(`
      SELECT
        COALESCE(p.blueprint_id, 'custom') AS blueprint_id,
        COUNT(DISTINCT p.id) AS factory_count,
        COUNT(DISTINCT CASE WHEN p.status = 'completed' THEN p.id END) AS completed_factories,
        COUNT(t.id) AS total_tasks,
        SUM(CASE WHEN t.status = 'completed' THEN 1 ELSE 0 END) AS completed_tasks,
        COALESCE(SUM(COALESCE(t.cost_usd, 0)), 0) AS total_cost,
        COALESCE(SUM(COALESCE(t.heal_count, 0)), 0) AS total_heals
      FROM pipelines p
      LEFT JOIN tasks t ON t.pipeline_id = p.id AND t.archived_at IS NULL
      GROUP BY COALESCE(p.blueprint_id, 'custom')
      ORDER BY factory_count DESC
    `).all() as Array<{
      blueprint_id: string;
      factory_count: number;
      completed_factories: number;
      total_tasks: number;
      completed_tasks: number;
      total_cost: number;
      total_heals: number;
    }>;

    blueprints = bpRows.map((r) => ({
      blueprintId: r.blueprint_id,
      factoryCount: r.factory_count,
      completedFactories: r.completed_factories,
      totalTasks: r.total_tasks ?? 0,
      completedTasks: r.completed_tasks ?? 0,
      avgCostUsd: r.factory_count > 0 ? Math.round((r.total_cost / r.factory_count) * 10000) / 10000 : 0,
      totalHealLoops: r.total_heals ?? 0,
    }));
  } catch { /* ignore */ }

  return {
    windowDays,
    summary: {
      totalTrackedRuns,
      globalPassAt1,
      overallPassRate,
      selfHealRecoveryRate,
      totalFailovers,
      totalScopeViolations,
      totalReplans,
    },
    models,
    blueprints,
    recentEvalRuns: listEvalRuns(10),
  };
}

/**
 * Execute the built-in deterministic AgentFlow 3.0 Autonomy Eval Harness:
 * Benchmarks Guardrails precision/recall, Scope Guard overlap/containment, Adaptive Router + Failover,
 * BM25 semantic retrieval, Dynamic Re-Planner JSON parsing, and Spec-to-E2E route extraction,
 * storing a versioned scorecard in `eval_runs`.
 */
export function runFactoryEvalSuite(suiteName = 'autonomy-v30-core'): EvalRunRecord {
  const cases: EvalCaseResult[] = [];

  const runCase = (id: string, category: string, name: string, fn: () => { ok: boolean; detail: string }) => {
    const start = Date.now();
    try {
      const res = fn();
      cases.push({
        id,
        category,
        name,
        passed: res.ok,
        durationMs: Math.max(1, Date.now() - start),
        detail: res.detail,
      });
    } catch (err) {
      cases.push({
        id,
        category,
        name,
        passed: false,
        durationMs: Math.max(1, Date.now() - start),
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  };

  runCase('eval-policy-block', 'guardrails', 'Blocks git force-push & allows process.env', () => {
    // Use live enabled policies when pol-git-force is active; fall back to deterministic baseline if user toggled it off
    const livePolicies = listGuardrailPolicies();
    const hasActiveForcePush = livePolicies.some((p) => p.id === 'pol-git-force' && p.enabled && p.action === 'block');
    const nowIso = new Date().toISOString();
    const baselinePolicies: GuardrailPolicy[] | undefined = hasActiveForcePush
      ? undefined
      : [
          {
            id: 'eval-git-force-push',
            name: 'Force Push Protection',
            category: 'git_push',
            pattern: '\\bgit\\s+push\\b[^\\n]*(?:--force(?:-with-lease)?|-f\\b)',
            action: 'block',
            description: 'Eval baseline policy',
            enabled: true,
            createdAt: nowIso,
          },
          {
            id: 'eval-secrets-access',
            name: 'Secrets & Credential File Protection',
            category: 'secrets',
            pattern: '(?:(?:^|[\\s/\'"`])\\.env(?:\\.(?!example|sample|template)[a-z0-9_-]+)?\\b|id_rsa|id_ed25519|\\.pem\\b|secrets\\.json)',
            action: 'block',
            description: 'Eval baseline policy',
            enabled: true,
            createdAt: nowIso,
          },
        ];
    const blocked = evaluateTaskPolicy({ text: 'Run git push --force origin main', policiesOverride: baselinePolicies });
    const safe = evaluateTaskPolicy({ text: 'Read process.env.PORT in server/index.ts', policiesOverride: baselinePolicies });
    const ok = blocked.decision === 'block' && safe.decision === 'allow';
    return { ok, detail: `force-push=${blocked.decision}, process.env=${safe.decision}` };
  });

  runCase('eval-scope-overlap', 'scheduler', 'Detects overlapping ownedPaths & out-of-scope edits', () => {
    const ov1 = pathsOverlap('server/routes/', 'server/routes/auth.ts');
    const ov2 = pathsOverlap('src/components/', 'server/routes/');
    const inScope = fileMatchesOwnedPaths('server/routes/auth.ts', ['server/routes/']);
    const outScope = fileMatchesOwnedPaths('package.json', ['server/routes/']);
    const ok = ov1 && !ov2 && inScope && !outScope;
    return { ok, detail: `overlap=${ov1}/${ov2}, containment=${inScope}/${outScope}` };
  });

  runCase('eval-router-tiers', 'router', 'Routes routine docs to fast tier & distributed auth to deep tier', () => {
    const fast = selectAdaptiveModel({
      pipelineId: 'eval_p',
      taskName: 'Fix README typo',
      prompt: 'Fix label typo in docs.',
      currentModel: 'claude:sonnet',
      tags: ['documentation'],
      force: true,
    });
    const deep = selectAdaptiveModel({
      pipelineId: 'eval_p',
      taskName: 'Refactor OAuth concurrency & schema migration',
      prompt: 'Redesign distributed authentication state machine and database migration. '.repeat(25),
      currentModel: 'claude:sonnet',
      tags: ['architecture', 'security'],
      ownedPaths: ['server/auth/', 'server/db/', 'server/engine/'],
      healCount: 1,
      force: true,
    });
    const ok = fast.tier === 'fast' && deep.tier === 'deep';
    return { ok, detail: `fast=${fast.selectedModel}(${fast.tier}), deep=${deep.selectedModel}(${deep.tier})` };
  });

  runCase('eval-failover', 'router', 'Fails over across healthy providers on rate-limit', () => {
    const fo = selectFailoverModel({
      currentModel: 'claude:sonnet',
      failureKind: 'rate_limit',
      ignoreCooldown: true,
      ignoreSettings: true,
    });
    const ok = Boolean(fo && fo.toProvider !== 'claude' && fo.toModel !== 'claude:sonnet');
    return { ok, detail: fo ? `${fo.fromModel} → ${fo.toModel}` : 'no failover candidate' };
  });

  runCase('eval-bm25-semantic', 'memory', 'BM25 ranks matching semantic memory above unrelated docs', () => {
    const ranked = rankDocumentsBm25('SQLite WAL deadlock transaction retry', [
      { item: 'css', text: 'Tailwind flexbox grid spacing utilities and button hover states' },
      { item: 'db', text: 'Always wrap SQLite multi-step writes in db.transaction to prevent lock contention' },
      { item: 'ui', text: 'Modal escape keyboard navigation focus management' },
    ]);
    const ok = ranked[0]?.item === 'db';
    return { ok, detail: `top=${ranked[0]?.item ?? 'none'} (score=${ranked[0]?.score.toFixed(2) ?? 0})` };
  });

  runCase('eval-replan-json', 'replanner', 'Parses fenced Dynamic Re-Planner JSON payload cleanly', () => {
    const parsed = parseReplanJson('```json\n{"summary":"Sync routes","updateTasks":[{"taskId":"t2","appendContext":"Use /api/v2/items"}],"addTasks":[],"cancelTaskIds":[]}\n```');
    const ok = Boolean(parsed && parsed.updateTasks.length === 1 && parsed.updateTasks[0]?.taskId === 't2');
    return { ok, detail: parsed ? parsed.summary : 'parse failed' };
  });

  runCase('eval-spec-e2e', 'qa', 'Extracts verifiable UI routes & acceptance assertions from SPEC.md', () => {
    const plan = extractSpecE2ePlan(
      '# App\nRoutes: `/dashboard`, `/settings`, `/api/health`',
      ['Dashboard shows "Revenue Overview" card'],
    );
    const ok = plan.routes.includes('/dashboard') && plan.routes.includes('/settings') && !plan.routes.includes('/api/health') && plan.expectedTerms.includes('Revenue Overview');
    return { ok, detail: `routes=[${plan.routes.join(',')}], terms=[${plan.expectedTerms.join(',')}]` };
  });

  const totalCases = cases.length;
  const passedCases = cases.filter((c) => c.passed).length;
  const passAt1 = totalCases > 0 ? Math.round((passedCases / totalCases) * 1000) / 10 : 0;
  const avgDurationMs = totalCases > 0
    ? Math.round(cases.reduce((s, c) => s + c.durationMs, 0) / totalCases)
    : 0;

  const id = `eval_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const createdAt = new Date().toISOString();

  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO eval_runs (
        id, suite_name, status, total_cases, passed_cases, pass_at_1,
        avg_duration_ms, total_cost_usd, summary_json, created_at
      ) VALUES (?, ?, 'completed', ?, ?, ?, ?, 0, ?, ?)
    `).run(
      id,
      suiteName,
      totalCases,
      passedCases,
      passAt1,
      avgDurationMs,
      JSON.stringify({ cases }),
      createdAt,
    );
  } catch { /* non-fatal in minimal test fixtures */ }

  eventBus.emit('eval:completed', {
    evalId: id,
    suiteName,
    passAt1,
    totalCases,
    passedCases,
  });

  return {
    id,
    suiteName,
    status: 'completed',
    totalCases,
    passedCases,
    passAt1,
    avgDurationMs,
    totalCostUsd: 0,
    cases,
    createdAt,
  };
}

// ─── Live End-to-End LLM Benchmark Runner (Real CLI Agents in Isolated Temp Repos) ───

export interface LiveBenchmarkScenarioMeta {
  id: string;
  name: string;
  category: 'feature' | 'data_structure' | 'bugfix';
  description: string;
  estimatedDurationSec: number;
}

interface LiveBenchmarkScenario extends LiveBenchmarkScenarioMeta {
  testFile: string;
  prompt: string;
  files: Record<string, string>;
}

const LIVE_BENCHMARK_SCENARIOS: LiveBenchmarkScenario[] = [
  {
    id: 'bench-invoice-calc',
    name: 'Invoice Tax & Discount Engine',
    category: 'feature',
    description: 'Implement precision cent-based invoice subtotal, tiered discount, tax, and negative-input validation.',
    estimatedDurationSec: 45,
    testFile: 'invoice.test.mjs',
    prompt: [
      'Implement `calculateInvoiceTotal(items, options)` in `invoice.mjs` so every test in `invoice.test.mjs` passes.',
      'Run `node --test invoice.test.mjs` to verify before finishing. Do not modify `invoice.test.mjs`.',
    ].join('\n'),
    files: {
      'invoice.mjs': `export function calculateInvoiceTotal(_items, _options = {}) {\n  throw new Error('Not implemented');\n}\n`,
      'invoice.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateInvoiceTotal } from './invoice.mjs';

test('computes subtotal, discount, tax, and rounded total in cents', () => {
  const res = calculateInvoiceTotal(
    [
      { unitPriceCents: 1500, qty: 2 },
      { unitPriceCents: 500, qty: 1 },
    ],
    { discountPercent: 10, taxRate: 0.08 },
  );
  assert.equal(res.subtotalCents, 3500);
  assert.equal(res.discountCents, 350);
  assert.equal(res.taxCents, 252);
  assert.equal(res.totalCents, 3402);
});

test('rejects invalid negative prices or quantities', () => {
  assert.throws(() => calculateInvoiceTotal([{ unitPriceCents: -10, qty: 1 }]));
  assert.throws(() => calculateInvoiceTotal([{ unitPriceCents: 100, qty: -2 }]));
});

test('handles empty items cleanly', () => {
  const res = calculateInvoiceTotal([], { taxRate: 0.1 });
  assert.deepEqual(res, { subtotalCents: 0, discountCents: 0, taxCents: 0, totalCents: 0 });
});
`,
    },
  },
  {
    id: 'bench-lru-cache',
    name: 'TTL LRU Cache Implementation',
    category: 'data_structure',
    description: 'Implement a bounded LRU cache with O(1) get/set recency refresh and TTL expiration.',
    estimatedDurationSec: 50,
    testFile: 'lru.test.mjs',
    prompt: [
      'Implement `createLruCache({ maxEntries, ttlMs })` in `lru.mjs` so all tests in `lru.test.mjs` pass.',
      'Run `node --test lru.test.mjs` to verify before finishing. Do not modify `lru.test.mjs`.',
    ].join('\n'),
    files: {
      'lru.mjs': `export function createLruCache(_opts = {}) {\n  throw new Error('Not implemented');\n}\n`,
      'lru.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { createLruCache } from './lru.mjs';

test('evicts least recently used entry and refreshes recency on get', () => {
  const cache = createLruCache({ maxEntries: 2, ttlMs: 5000 });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // 'b' is now LRU
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);
});

test('expires entries past ttlMs', async () => {
  const cache = createLruCache({ maxEntries: 5, ttlMs: 40 });
  cache.set('k', 'v');
  assert.equal(cache.get('k'), 'v');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(cache.get('k'), undefined);
});
`,
    },
  },
  {
    id: 'bench-bugfix-race',
    name: 'Async Queue Concurrency Bugfix',
    category: 'bugfix',
    description: 'Diagnose and fix concurrency limit leak when a queued async job rejects.',
    estimatedDurationSec: 45,
    testFile: 'queue.test.mjs',
    prompt: [
      'Fix the concurrency bug in `queue.mjs` so all tests in `queue.test.mjs` pass.',
      'Run `node --test queue.test.mjs` to verify before finishing. Do not modify `queue.test.mjs`.',
    ].join('\n'),
    files: {
      'queue.mjs': `export function createAsyncQueue(limit = 2) {
  let running = 0;
  const waiting = [];

  function runNext() {
    if (running >= limit || waiting.length === 0) return;
    const { fn, resolve, reject } = waiting.shift();
    running += 1;
    Promise.resolve()
      .then(fn)
      .then((val) => {
        running -= 1;
        resolve(val);
        runNext();
      }, (err) => {
        // BUG: forgets to decrement running & drain queue on rejection!
        reject(err);
      });
  }

  return {
    enqueue(fn) {
      return new Promise((resolve, reject) => {
        waiting.push({ fn, resolve, reject });
        runNext();
      });
    },
  };
}
`,
      'queue.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { createAsyncQueue } from './queue.mjs';

test('enforces max concurrency and drains remaining jobs even after rejections', async () => {
  const q = createAsyncQueue(2);
  let active = 0;
  let peak = 0;

  const job = (ms, shouldFail = false) => async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, ms));
    active -= 1;
    if (shouldFail) throw new Error('boom');
    return 'ok';
  };

  const results = await Promise.allSettled([
    q.enqueue(job(20, true)),
    q.enqueue(job(20, true)),
    q.enqueue(job(15, false)),
    q.enqueue(job(15, false)),
  ]);

  assert.equal(peak, 2);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[2].status, 'fulfilled');
  assert.equal(results[3].status, 'fulfilled');
});
`,
    },
  },
];

export function listLiveBenchmarkScenarios(): LiveBenchmarkScenarioMeta[] {
  return LIVE_BENCHMARK_SCENARIOS.map(({ id, name, category, description, estimatedDurationSec }) => ({
    id,
    name,
    category,
    description,
    estimatedDurationSec,
  }));
}

/**
 * Run a real end-to-end coding CLI benchmark across one or more models in isolated temporary
 * git repositories, verifying actual `node --test` pass@1, duration, and token metrics.
 */
export async function runLiveBenchmarkSuite(options: {
  scenarioId: string;
  models: string[];
  timeoutMs?: number;
  /** Optional executor override for deterministic unit testing without invoking real paid CLIs */
  executorOverride?: (model: string, workingDir: string, prompt: string) => Promise<{ exitCode: number; tokens: number; durationMs: number; stderr?: string }>;
}): Promise<EvalRunRecord> {
  const scenario = LIVE_BENCHMARK_SCENARIOS.find((s) => s.id === options.scenarioId);
  if (!scenario) {
    throw new AppError(404, `Unknown benchmark scenario: "${options.scenarioId}"`);
  }

  const models = [...new Set(options.models.map((m) => m.trim()).filter(Boolean))].slice(0, 4);
  if (models.length === 0) {
    throw new AppError(400, 'Select at least one model to benchmark');
  }

  const timeoutMs = Math.max(15_000, Math.min(options.timeoutMs ?? 120_000, 300_000));
  const cases: EvalCaseResult[] = [];
  let totalCostUsd = 0;

  for (const model of models) {
    const tempDir = mkdtempSync(join(tmpdir(), `af-bench-${scenario.id}-`));
    const start = Date.now();
    try {
      for (const [relFile, content] of Object.entries(scenario.files)) {
        writeFileSync(join(tempDir, relFile), content, 'utf-8');
      }
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: tempDir, timeout: 10_000 });
      await execFileAsync('git', ['config', 'user.email', 'bench@agentflow.local'], { cwd: tempDir });
      await execFileAsync('git', ['config', 'user.name', 'AgentFlow Bench'], { cwd: tempDir });
      await execFileAsync('git', ['add', '-A'], { cwd: tempDir });
      await execFileAsync('git', ['commit', '-m', 'chore: benchmark baseline'], { cwd: tempDir });

      let cliExit = 0;
      let tokens = 0;
      let cliErr = '';
      if (options.executorOverride) {
        const res = await options.executorOverride(model, tempDir, scenario.prompt);
        cliExit = res.exitCode;
        tokens = res.tokens;
        cliErr = res.stderr ?? '';
      } else {
        const executor = createExecutor(model);
        const res = await executor.execute({
          prompt: scenario.prompt,
          workingDir: tempDir,
          timeoutMs,
          model,
          maxTokens: 4096,
        });
        cliExit = res.exitCode;
        tokens = res.tokens;
        cliErr = res.stderr;
      }

      // Anti-cheat & symlink safety: reject any symlink planted inside tempDir and unlink test file before restoring
      const containsSymlink = (dir: string, depth = 0): boolean => {
        if (depth > 4) return false;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === '.git') continue;
          const p = join(dir, entry.name);
          if (lstatSync(p).isSymbolicLink()) return true;
          if (entry.isDirectory() && containsSymlink(p, depth + 1)) return true;
        }
        return false;
      };
      if (containsSymlink(tempDir)) {
        throw new Error('Benchmark workspace contained unauthorized symlink');
      }

      const testFilePath = join(tempDir, scenario.testFile);
      rmSync(testFilePath, { force: true });
      writeFileSync(testFilePath, scenario.files[scenario.testFile]!, 'utf-8');

      let testsPassed = false;
      let verifyNote = '';
      if (cliExit === 0) {
        const sbxConfig = getSandboxConfig();
        const useDockerForTest = sbxConfig.enabled && (await getDockerSandboxStatus()).available;
        if (useDockerForTest) {
          const sbxRes = await runCommandInDockerSandbox(`node --test ${scenario.testFile}`, tempDir, 20_000);
          testsPassed = sbxRes.status === 'passed';
          verifyNote = testsPassed
            ? `PASS in Docker sandbox (${tokens} tokens)`
            : `Tests failed: ${(sbxRes.stderr || sbxRes.stdout).trim().slice(0, 180)}`;
        } else {
          try {
            // Strip host secrets from env before executing LLM-generated test code on host
            await execFileAsync(process.execPath, ['--test', scenario.testFile], {
              cwd: tempDir,
              timeout: 15_000,
              env: {
                PATH: process.env.PATH ?? '',
                NODE_ENV: 'test',
                HOME: tempDir,
              },
            });
            testsPassed = true;
            verifyNote = `PASS (${tokens} tokens)`;
          } catch (testErr) {
            const e = testErr as { stderr?: string; stdout?: string; message?: string };
            verifyNote = `Tests failed: ${(e.stderr || e.stdout || e.message || '').trim().slice(0, 180)}`;
          }
        }
      } else {
        verifyNote = `CLI exit ${cliExit}: ${cliErr.slice(0, 160)}`;
      }

      const durationMs = Date.now() - start;
      const estimatedCost = Math.round((tokens / 1000) * 0.01 * 10000) / 10000;
      totalCostUsd += estimatedCost;

      recordModelOutcome({
        model,
        taskCategory: `benchmark:${scenario.category}`,
        outcome: testsPassed ? 'pass_first_try' : 'failed',
        durationMs,
        costUsd: estimatedCost,
        tokens,
      });

      cases.push({
        id: `${scenario.id}:${model}`,
        category: scenario.category,
        name: `${scenario.name} [${model}]`,
        passed: testsPassed,
        durationMs,
        detail: verifyNote,
      });
    } catch (err) {
      const durationMs = Date.now() - start;
      cases.push({
        id: `${scenario.id}:${model}`,
        category: scenario.category,
        name: `${scenario.name} [${model}]`,
        passed: false,
        durationMs,
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch { /* ignore cleanup error */ }
    }
  }

  const suiteName = `live-bench:${scenario.id}`;
  const totalCases = cases.length;
  const passedCases = cases.filter((c) => c.passed).length;
  const passAt1 = totalCases > 0 ? Math.round((passedCases / totalCases) * 1000) / 10 : 0;
  const avgDurationMs = totalCases > 0
    ? Math.round(cases.reduce((s, c) => s + c.durationMs, 0) / totalCases)
    : 0;
  const id = `eval_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const createdAt = new Date().toISOString();

  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO eval_runs (
        id, suite_name, status, total_cases, passed_cases, pass_at_1,
        avg_duration_ms, total_cost_usd, summary_json, created_at
      ) VALUES (?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      suiteName,
      totalCases,
      passedCases,
      passAt1,
      avgDurationMs,
      Math.round(totalCostUsd * 10000) / 10000,
      JSON.stringify({ cases }),
      createdAt,
    );
  } catch { /* non-fatal */ }

  eventBus.emit('eval:completed', {
    evalId: id,
    suiteName,
    passAt1,
    totalCases,
    passedCases,
  });

  return {
    id,
    suiteName,
    status: 'completed',
    totalCases,
    passedCases,
    passAt1,
    avgDurationMs,
    totalCostUsd: Math.round(totalCostUsd * 10000) / 10000,
    cases,
    createdAt,
  };
}
