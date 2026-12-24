import { getDb } from '../db/connection.js';
import { getModelCliFlag, getProviderKey } from '../lib/provider-utils.js';
import { getPipelineBudgetStatus } from './budget-guard.js';

export type RoutingTier = 'fast' | 'balanced' | 'deep';
export type ModelOutcomeKind =
  | 'pass_first_try'
  | 'pass_after_heal'
  | 'rate_limited'
  | 'auth_failed'
  | 'failed';

export interface ModelRoutingDecision {
  selectedModel: string;
  originalModel: string;
  changed: boolean;
  tier: RoutingTier;
  complexityScore: number;
  reason: string;
}

export interface ModelPerformanceStat {
  model: string;
  provider: string;
  totalRuns: number;
  passFirstTry: number;
  passAfterHeal: number;
  failures: number;
  rateLimits: number;
  authErrors: number;
  passAt1Rate: number;
  overallPassRate: number;
  avgDurationMs: number;
  avgCostUsd: number;
  inCooldown: boolean;
}

export interface FailoverDecision {
  fromModel: string;
  toModel: string;
  fromProvider: string;
  toProvider: string;
  tier: RoutingTier;
  reason: string;
}

const HIGH_COMPLEXITY_RE = /\b(architect|architecture|schema|migration|security|auth|oauth|concurrency|race\s+condition|deadlock|refactor|distributed|conflict|merge|performance|memory\s+leak|protocol|encryption|database|state\s+machine|compiler|parser|planner)\b/gi;
const LOW_COMPLEXITY_RE = /\b(readme|typo|rename|comment|boilerplate|copywriting|changelog|docs|documentation|css\s+tweak|badge|label|placeholder|mock\s+data|formatting|lint\s+fix)\b/gi;

const PROVIDER_ORDER = ['claude', 'codex', 'gemini', 'antigravity'] as const;
const DEFAULT_COOLDOWN_MS = 10 * 60_000;

const PROVIDER_TIERS: Record<string, Record<RoutingTier, string[]>> = {
  claude: {
    fast: ['claude:haiku', 'claude:sonnet'],
    balanced: ['claude:sonnet', 'claude:fable'],
    deep: ['claude:opus', 'claude:fable', 'claude:sonnet'],
  },
  codex: {
    fast: ['codex:gpt-6.1-sol', 'codex:gpt-6.2-sol', 'codex:gpt-6-sol'],
    balanced: ['codex:gpt-6.2-sol', 'codex:gpt-6.2-astra'],
    deep: ['codex:gpt-6.3-astra', 'codex:gpt-6.2-astra', 'codex:gpt-6.1-terra'],
  },
  gemini: {
    fast: ['gemini:4-hydrogen', 'gemini:3.8-flash'],
    balanced: ['gemini:4-neon', 'gemini:3.1-pro'],
    deep: ['gemini:4-carbon', 'gemini:4-neon', 'gemini:3.1-pro'],
  },
  antigravity: {
    fast: ['antigravity:gemini-4-hydrogen', 'antigravity:gemini-3.8-flash'],
    balanced: ['antigravity:gemini-4-neon', 'antigravity:claude-sonnet-5-5'],
    deep: ['antigravity:gemini-4-carbon', 'antigravity:claude-opus-5-5'],
  },
};

const PRIMARY_MODEL_TIER: Record<string, RoutingTier> = {
  'claude:haiku': 'fast',
  'claude:sonnet': 'balanced',
  'claude:opus': 'deep',
  'claude:fable': 'deep',
  'codex:gpt-6-sol': 'fast',
  'codex:gpt-6.1-sol': 'fast',
  'codex:gpt-6.2-sol': 'balanced',
  'codex:gpt-6.2-astra': 'deep',
  'codex:gpt-6.3-astra': 'deep',
  'codex:gpt-6.1-terra': 'deep',
  'gemini:4-hydrogen': 'fast',
  'gemini:3.8-flash': 'fast',
  'gemini:4-neon': 'balanced',
  'gemini:3.1-pro': 'balanced',
  'gemini:4-carbon': 'deep',
  'antigravity:gemini-4-hydrogen': 'fast',
  'antigravity:gemini-3.8-flash': 'fast',
  'antigravity:gemini-4-neon': 'balanced',
  'antigravity:claude-sonnet-5-5': 'balanced',
  'antigravity:gemini-4-carbon': 'deep',
  'antigravity:claude-opus-5-5': 'deep',
};

export function inferModelTier(model: string): RoutingTier {
  const direct = PRIMARY_MODEL_TIER[model];
  if (direct) return direct;
  const lower = model.toLowerCase();
  if (/opus|carbon|6\.3|fable|terra|astra/.test(lower)) return 'deep';
  if (/haiku|hydrogen|flash|mini|6\.1-sol|6-sol/.test(lower)) return 'fast';
  return 'balanced';
}

export function recordModelOutcome(input: {
  pipelineId?: string | null;
  taskId?: string | null;
  model: string;
  tier?: RoutingTier;
  taskCategory?: string;
  outcome: ModelOutcomeKind;
  durationMs?: number;
  costUsd?: number;
  tokens?: number;
}): void {
  try {
    const db = getDb();
    const provider = getProviderKey(input.model);
    const tier = input.tier ?? inferModelTier(input.model);
    const id = `mo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    db.prepare(`
      INSERT INTO model_outcomes (
        id, pipeline_id, task_id, provider, model, tier, task_category,
        outcome, duration_ms, cost_usd, tokens, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.pipelineId ?? null,
      input.taskId ?? null,
      provider,
      input.model,
      tier,
      input.taskCategory ?? 'general',
      input.outcome,
      Math.max(0, Math.round(input.durationMs ?? 0)),
      Math.max(0, Number(input.costUsd ?? 0)),
      Math.max(0, Math.round(input.tokens ?? 0)),
      new Date().toISOString(),
    );
  } catch {
    // Non-fatal in minimal unit tests without model_outcomes table
  }
}

export function isProviderInCooldown(provider: string, cooldownMs = DEFAULT_COOLDOWN_MS): boolean {
  try {
    const db = getDb();
    const cutoff = new Date(Date.now() - cooldownMs).toISOString();
    // Provider remains in cooldown if its latest rate_limited/auth_failed event within the window
    // is newer than its latest successful outcome (concurrent generic failures do NOT clear cooldown).
    const lastThrottle = db
      .prepare(`
        SELECT MAX(rowid) AS rid
        FROM model_outcomes
        WHERE provider = ? AND created_at >= ? AND outcome IN ('rate_limited', 'auth_failed')
      `)
      .get(provider, cutoff) as { rid: number | null } | undefined;
    if (!lastThrottle?.rid) return false;

    const lastSuccess = db
      .prepare(`
        SELECT MAX(rowid) AS rid
        FROM model_outcomes
        WHERE provider = ? AND created_at >= ? AND outcome IN ('pass_first_try', 'pass_after_heal')
      `)
      .get(provider, cutoff) as { rid: number | null } | undefined;
    return !lastSuccess?.rid || lastThrottle.rid > lastSuccess.rid;
  } catch {
    return false;
  }
}

export function getModelPerformanceStats(windowDays = 30): ModelPerformanceStat[] {
  try {
    const db = getDb();
    const cutoff = new Date(Date.now() - windowDays * 86_400_000).toISOString();
    const rows = db
      .prepare(`
        SELECT
          model,
          provider,
          COUNT(*) AS total_runs,
          SUM(CASE WHEN outcome = 'pass_first_try' THEN 1 ELSE 0 END) AS pass_first,
          SUM(CASE WHEN outcome = 'pass_after_heal' THEN 1 ELSE 0 END) AS pass_heal,
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failures,
          SUM(CASE WHEN outcome = 'rate_limited' THEN 1 ELSE 0 END) AS rate_limits,
          SUM(CASE WHEN outcome = 'auth_failed' THEN 1 ELSE 0 END) AS auth_errors,
          AVG(duration_ms) AS avg_duration_ms,
          AVG(cost_usd) AS avg_cost_usd
        FROM model_outcomes
        WHERE created_at >= ?
        GROUP BY model, provider
        ORDER BY total_runs DESC
      `)
      .all(cutoff) as Array<{
        model: string;
        provider: string;
        total_runs: number;
        pass_first: number;
        pass_heal: number;
        failures: number;
        rate_limits: number;
        auth_errors: number;
        avg_duration_ms: number;
        avg_cost_usd: number;
      }>;

    return rows.map((r) => {
      const total = r.total_runs || 1;
      const passFirst = r.pass_first ?? 0;
      const passHeal = r.pass_heal ?? 0;
      return {
        model: r.model,
        provider: r.provider,
        totalRuns: r.total_runs,
        passFirstTry: passFirst,
        passAfterHeal: passHeal,
        failures: r.failures ?? 0,
        rateLimits: r.rate_limits ?? 0,
        authErrors: r.auth_errors ?? 0,
        passAt1Rate: Math.round((passFirst / total) * 1000) / 10,
        overallPassRate: Math.round(((passFirst + passHeal) / total) * 1000) / 10,
        avgDurationMs: Math.round(r.avg_duration_ms ?? 0),
        avgCostUsd: Math.round((r.avg_cost_usd ?? 0) * 10000) / 10000,
        inCooldown: isProviderInCooldown(r.provider),
      };
    });
  } catch {
    return [];
  }
}

export function isCrossProviderFailoverEnabled(): boolean {
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT value FROM settings WHERE key = 'cross_provider_failover'")
      .get() as { value: string } | undefined;
    return row ? row.value !== 'false' : true;
  } catch {
    return true;
  }
}

function isProviderEnabledInSettings(provider: string): boolean {
  try {
    const db = getDb();
    const row = db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(`provider_${provider}_enabled`) as { value: string } | undefined;
    return row?.value !== 'false';
  } catch {
    return true;
  }
}

function resolveTierModelFromDb(
  provider: string,
  tier: RoutingTier,
  fallback: string,
  statsByModel?: Map<string, ModelPerformanceStat>,
): string {
  const candidates = PROVIDER_TIERS[provider]?.[tier] ?? [];
  if (candidates.length === 0) return fallback;

  try {
    const db = getDb();
    const totalForProvider = db
      .prepare('SELECT COUNT(*) AS c FROM models WHERE provider = ?')
      .get(provider) as { c: number };
    if (totalForProvider.c === 0) {
      // Minimal unit tests with an unseeded models table fall back to static tier table
      return candidates[0] ?? fallback;
    }

    const enabledModels = db
      .prepare('SELECT id FROM models WHERE provider = ? AND enabled = 1')
      .all(provider) as Array<{ id: string }>;
    const enabledSet = new Set(enabledModels.map((m) => m.id));

    const available = candidates.filter((c) => enabledSet.has(c));
    if (available.length === 0) {
      // Provider models exist in DB but none of the target tier are enabled — keep caller's model safely
      return fallback;
    }

    // If empirical telemetry has >= 3 runs on multiple candidates, prefer the higher pass@1 model
    if (statsByModel && available.length > 1) {
      const scored = available.map((id, idx) => {
        const st = statsByModel.get(id);
        const empirical = st && st.totalRuns >= 3 ? st.passAt1Rate : null;
        return { id, idx, empirical };
      });
      if (scored.some((s) => s.empirical !== null)) {
        scored.sort((a, b) => {
          const scoreA = a.empirical ?? 70;
          const scoreB = b.empirical ?? 70;
          if (scoreB !== scoreA) return scoreB - scoreA;
          return a.idx - b.idx;
        });
        return scored[0]!.id;
      }
    }

    return available[0]!;
  } catch {
    return candidates[0] ?? fallback;
  }
}

/**
 * AgentFlow 3.0 Cross-Provider Failover:
 * When a provider hits rate-limit, auth expiry, or repeated failure, automatically picks
 * the best healthy equivalent-tier model from another enabled provider (avoiding providers
 * currently in cooldown and preferring stronger historical pass@1 rates).
 */
export function selectFailoverModel(input: {
  currentModel: string;
  failureKind: 'rate_limit' | 'auth' | 'error';
  tier?: RoutingTier;
  excludeProviders?: string[];
  ignoreCooldown?: boolean;
  ignoreSettings?: boolean;
}): FailoverDecision | null {
  const fromProvider = getProviderKey(input.currentModel);
  const tier = input.tier ?? inferModelTier(input.currentModel);
  const excluded = new Set([fromProvider, ...(input.excludeProviders ?? [])]);

  const stats = getModelPerformanceStats();
  const statsByModel = new Map(stats.map((s) => [s.model, s]));

  interface CandidateChoice {
    provider: string;
    model: string;
    rankScore: number;
  }
  const choices: CandidateChoice[] = [];

  for (let idx = 0; idx < PROVIDER_ORDER.length; idx++) {
    const provider = PROVIDER_ORDER[idx]!;
    if (excluded.has(provider)) continue;
    if (!input.ignoreSettings && !isProviderEnabledInSettings(provider)) continue;
    if (!input.ignoreCooldown && isProviderInCooldown(provider)) continue;

    const resolved = input.ignoreSettings
      ? (PROVIDER_TIERS[provider]?.[tier]?.[0] ?? '')
      : resolveTierModelFromDb(provider, tier, '', statsByModel);
    if (!resolved) continue;

    const st = statsByModel.get(resolved);
    const empirical = st && st.totalRuns >= 2 ? st.passAt1Rate : 75;
    // Slight deterministic tiebreaker toward earlier preferred providers
    choices.push({
      provider,
      model: resolved,
      rankScore: empirical - idx * 1.5,
    });
  }

  if (choices.length === 0) return null;
  choices.sort((a, b) => b.rankScore - a.rankScore);
  const winner = choices[0]!;

  return {
    fromModel: input.currentModel,
    toModel: winner.model,
    fromProvider,
    toProvider: winner.provider,
    tier,
    reason: `Cross-provider failover (${input.failureKind}): ${fromProvider} → ${winner.provider} [${tier} tier]`,
  };
}

/**
 * Models that can review work written by `authorModel`, best first: one per other enabled provider,
 * then a different model of the author's own provider for single-provider setups.
 */
export function selectReviewerModels(authorModel: string): string[] {
  const authorProvider = getProviderKey(authorModel);
  const authorTier = inferModelTier(authorModel);
  const tier: RoutingTier = authorTier === 'fast' ? 'balanced' : authorTier;

  const reviewers: string[] = [];
  const excludeProviders: string[] = [];
  for (;;) {
    const next = selectFailoverModel({ currentModel: authorModel, failureKind: 'error', tier, excludeProviders });
    if (!next) break;
    reviewers.push(next.toModel);
    excludeProviders.push(next.toProvider);
  }

  const authorFlag = getModelCliFlag(authorModel);
  const enabled = new Set(
    (getDb().prepare('SELECT id FROM models WHERE provider = ? AND enabled = 1').all(authorProvider) as Array<{ id: string }>)
      .map((row) => row.id),
  );
  const sibling = [...(PROVIDER_TIERS[authorProvider]?.[tier] ?? []), ...(PROVIDER_TIERS[authorProvider]?.balanced ?? [])]
    .find((id) => enabled.has(id) && id !== authorModel && getModelCliFlag(id) !== authorFlag);
  // Keep room for it: the caller tries only a few models.
  if (sibling) reviewers.splice(2, 0, sibling);
  return reviewers;
}

export function isAdaptiveRoutingEnabled(): boolean {
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT value FROM settings WHERE key = 'adaptive_model_routing'")
      .get() as { value: string } | undefined;
    return row?.value === 'true';
  } catch {
    return false;
  }
}

/**
 * Score task complexity (0..100) and adaptively route between fast/economical, balanced,
 * and deep-reasoning models within the task's provider family while respecting budget caps
 * and empirical model performance telemetry.
 */
export function selectAdaptiveModel(input: {
  pipelineId: string;
  taskName: string;
  prompt: string;
  currentModel: string;
  tags?: string[];
  ownedPaths?: string[];
  healCount?: number;
  force?: boolean;
}): ModelRoutingDecision {
  const enabled = input.force === true || isAdaptiveRoutingEnabled();
  if (!enabled) {
    return {
      selectedModel: input.currentModel,
      originalModel: input.currentModel,
      changed: false,
      tier: 'balanced',
      complexityScore: 50,
      reason: 'Adaptive model routing disabled',
    };
  }

  let score = 45;
  const reasons: string[] = [];
  const combined = `${input.taskName}\n${input.prompt}`;
  const tags = (input.tags ?? []).map((t) => t.toLowerCase());

  const highMatches = combined.match(HIGH_COMPLEXITY_RE);
  if (highMatches && highMatches.length > 0) {
    const boost = Math.min(35, highMatches.length * 12);
    score += boost;
    reasons.push(`high-reasoning keywords (+${boost})`);
  }

  const lowMatches = combined.match(LOW_COMPLEXITY_RE);
  if (lowMatches && lowMatches.length > 0) {
    const reduction = Math.min(30, lowMatches.length * 12);
    score -= reduction;
    reasons.push(`routine/docs signals (-${reduction})`);
  }

  if (tags.some((t) => ['architecture', 'security', 'refactor', 'backend'].includes(t))) {
    score += 12;
    reasons.push('complex tag (+12)');
  }
  if (tags.includes('documentation') && !tags.includes('architecture')) {
    score -= 15;
    reasons.push('documentation tag (-15)');
  }

  if ((input.ownedPaths?.length ?? 0) >= 3) {
    score += 10;
    reasons.push('multi-module file scope (+10)');
  }
  if (input.prompt.length > 1400) {
    score += 10;
    reasons.push('detailed specification (+10)');
  } else if (input.prompt.length < 280) {
    score -= 10;
    reasons.push('short brief (-10)');
  }

  if ((input.healCount ?? 0) >= 1) {
    score += 25;
    reasons.push('prior self-heal failure (+25)');
  }

  // Budget-aware downgrade when >=75% spent and task is not high complexity
  let budgetPressure = false;
  try {
    const budget = getPipelineBudgetStatus(input.pipelineId);
    if (budget.percent !== null && budget.percent >= 75 && score < 68) {
      score -= 18;
      budgetPressure = true;
      reasons.push(`budget pressure at ${budget.percent}% (-18)`);
    }
  } catch {
    // Ignore if pipeline row absent in standalone unit test
  }

  const clampedScore = Math.max(0, Math.min(100, Math.round(score)));
  const tier: RoutingTier = clampedScore >= 70 ? 'deep' : clampedScore <= 34 ? 'fast' : 'balanced';

  const provider = getProviderKey(input.currentModel);
  const stats = getModelPerformanceStats();
  const statsByModel = new Map(stats.map((s) => [s.model, s]));

  // If the task's provider is currently in rate-limit/auth cooldown and cross-provider failover is on, fail over proactively!
  let selectedModel = resolveTierModelFromDb(provider, tier, input.currentModel, statsByModel);
  if (isCrossProviderFailoverEnabled() && isProviderInCooldown(provider)) {
    const failover = selectFailoverModel({
      currentModel: selectedModel,
      failureKind: 'rate_limit',
      tier,
    });
    if (failover) {
      selectedModel = failover.toModel;
      reasons.push(`proactive cooldown failover ${failover.fromProvider} → ${failover.toProvider}`);
    }
  }

  const changed = selectedModel !== input.currentModel;

  return {
    selectedModel,
    originalModel: input.currentModel,
    changed,
    tier,
    complexityScore: clampedScore,
    reason:
      reasons.length > 0
        ? `Routed to ${tier} tier (score ${clampedScore}/100${budgetPressure ? ', budget-aware' : ''}): ${reasons.join(', ')}`
        : `Routed to ${tier} tier (score ${clampedScore}/100)`,
  };
}
