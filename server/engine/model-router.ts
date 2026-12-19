import { getDb } from '../db/connection.js';
import { getProviderKey } from '../lib/provider-utils.js';
import { getPipelineBudgetStatus } from './budget-guard.js';

export type RoutingTier = 'fast' | 'balanced' | 'deep';

export interface ModelRoutingDecision {
  selectedModel: string;
  originalModel: string;
  changed: boolean;
  tier: RoutingTier;
  complexityScore: number;
  reason: string;
}

const HIGH_COMPLEXITY_RE = /\b(architect|architecture|schema|migration|security|auth|oauth|concurrency|race\s+condition|deadlock|refactor|distributed|conflict|merge|performance|memory\s+leak|protocol|encryption|database|state\s+machine|compiler|parser|planner)\b/gi;
const LOW_COMPLEXITY_RE = /\b(readme|typo|rename|comment|boilerplate|copywriting|changelog|docs|documentation|css\s+tweak|badge|label|placeholder|mock\s+data|formatting|lint\s+fix)\b/gi;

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

function resolveTierModelFromDb(provider: string, tier: RoutingTier, fallback: string): string {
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

    for (const candidate of candidates) {
      if (enabledSet.has(candidate)) {
        return candidate;
      }
    }
    // Provider models exist in DB but none of the target tier are enabled — keep caller's model safely
    return fallback;
  } catch {
    return candidates[0] ?? fallback;
  }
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
 * and deep-reasoning models within the task's provider family while respecting budget caps.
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
  const selectedModel = resolveTierModelFromDb(provider, tier, input.currentModel);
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
