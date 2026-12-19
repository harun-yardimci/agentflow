import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';

export type PolicyAction = 'allow' | 'warn' | 'require_approval' | 'block';
export type PolicyCategory =
  | 'dependency'
  | 'database'
  | 'secrets'
  | 'git_push'
  | 'deploy'
  | 'network';

export interface GuardrailPolicy {
  id: string;
  name: string;
  category: PolicyCategory;
  pattern: string;
  action: PolicyAction;
  description: string;
  enabled: boolean;
  createdAt: string;
}

export interface PolicyMatch {
  policyId: string;
  name: string;
  category: PolicyCategory;
  action: PolicyAction;
  description: string;
  matchedText: string;
}

export interface PolicyEvaluationResult {
  decision: PolicyAction;
  matches: PolicyMatch[];
}

interface PolicyRow {
  id: string;
  name: string;
  category: string;
  pattern: string;
  action: string;
  description: string;
  enabled: number;
  created_at: string;
}

const DEFAULT_POLICIES: Array<{
  id: string;
  name: string;
  category: PolicyCategory;
  pattern: string;
  action: PolicyAction;
  description: string;
}> = [
  {
    id: 'pol-deps-install',
    name: 'Package Dependency Change',
    category: 'dependency',
    pattern: '\\b(npm\\s+(install|i|add)|pnpm\\s+add|yarn\\s+add|pip\\s+install|cargo\\s+add)\\b',
    action: 'warn',
    description: 'Adding or changing third-party package dependencies',
  },
  {
    id: 'pol-db-destructive',
    name: 'Destructive Database Operation',
    category: 'database',
    pattern: '\\b(DROP\\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE\\s+TABLE|prisma\\s+migrate\\s+reset|DELETE\\s+FROM\\s+[a-z0-9_]+\\s*;)\\b',
    action: 'require_approval',
    description: 'Irreversible database schema drop or mass data deletion',
  },
  {
    id: 'pol-secrets-access',
    name: 'Secret or Credential File Access',
    category: 'secrets',
    pattern: '((?:^|[\\s/\'"`])\\.env(\\.production|\\.local)?\\b|credentials\\.json|id_rsa|AWS_SECRET_ACCESS_KEY|STRIPE_SECRET_KEY)',
    action: 'require_approval',
    description: 'Touching environment secrets, private keys, or credential manifests',
  },
  {
    id: 'pol-git-force',
    name: 'Git Force Push / Hard Reset',
    category: 'git_push',
    pattern: '\\bgit\\s+(push\\s+[^\\n]*(-f|--force|--force-with-lease)|reset\\s+--hard)\\b',
    action: 'block',
    description: 'Rewriting remote git history or discarding local commits forcibly',
  },
  {
    id: 'pol-prod-deploy',
    name: 'Production Deployment Command',
    category: 'deploy',
    pattern: '\\b(vercel\\s+--prod|wrangler\\s+deploy|terraform\\s+apply|kubectl\\s+apply|fly\\s+deploy|firebase\\s+deploy)\\b',
    action: 'require_approval',
    description: 'Deploying directly to live production infrastructure',
  },
  {
    id: 'pol-network-exfil',
    name: 'External Data Transfer',
    category: 'network',
    pattern: '\\b(curl\\s+[^\\n]*(-X\\s+POST|--data|-d\\s)|scp\\s+|rsync\\s+[^\\n]*@)\\b',
    action: 'warn',
    description: 'Sending outbound payloads or files to external hosts',
  },
];

const ACTION_PRIORITY: Record<PolicyAction, number> = {
  allow: 0,
  warn: 1,
  require_approval: 2,
  block: 3,
};

function toPolicy(row: PolicyRow): GuardrailPolicy {
  return {
    id: row.id,
    name: row.name,
    category: (row.category as PolicyCategory) || 'dependency',
    pattern: row.pattern,
    action: (row.action as PolicyAction) || 'require_approval',
    description: row.description ?? '',
    enabled: row.enabled !== 0,
    createdAt: row.created_at,
  };
}

const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]/;
const ADJACENT_QUANTIFIER_RE = /[+*]\s*[+*]/;

function assertSafePolicyRegex(pattern: string): void {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 500) {
    throw new AppError(400, 'Guardrail policy pattern must be 1–500 characters');
  }
  if (NESTED_QUANTIFIER_RE.test(trimmed) || ADJACENT_QUANTIFIER_RE.test(trimmed)) {
    throw new AppError(400, 'Guardrail policy regex contains unsafe nested quantifiers (ReDoS risk)');
  }
  try {
    new RegExp(trimmed, 'i');
  } catch {
    throw new AppError(400, 'Invalid regex pattern for guardrail policy');
  }
}

export function seedGuardrailPolicies(): void {
  const db = getDb();
  const seededFlag = db
    .prepare("SELECT value FROM settings WHERE key = 'guardrail_policies_seeded'")
    .get() as { value: string } | undefined;
  if (seededFlag?.value === 'true') return;

  const count = db.prepare('SELECT COUNT(*) AS c FROM guardrail_policies').get() as { c: number };
  if (count.c > 0) {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('guardrail_policies_seeded', 'true')").run();
    return;
  }

  const now = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO guardrail_policies (id, name, category, pattern, action, description, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `);
  db.transaction(() => {
    for (const p of DEFAULT_POLICIES) {
      ins.run(p.id, p.name, p.category, p.pattern, p.action, p.description, now);
    }
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('guardrail_policies_seeded', 'true')").run();
  })();
}

export function listGuardrailPolicies(): GuardrailPolicy[] {
  seedGuardrailPolicies();
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM guardrail_policies ORDER BY created_at ASC')
    .all() as PolicyRow[];
  return rows.map(toPolicy);
}

export function createGuardrailPolicy(input: {
  name: string;
  category: PolicyCategory;
  pattern: string;
  action: PolicyAction;
  description?: string;
  enabled?: boolean;
}): GuardrailPolicy {
  const db = getDb();
  assertSafePolicyRegex(input.pattern);

  const id = `pol_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO guardrail_policies (id, name, category, pattern, action, description, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.name.trim().slice(0, 120),
    input.category,
    input.pattern.trim().slice(0, 500),
    input.action,
    (input.description ?? '').trim().slice(0, 500),
    input.enabled === false ? 0 : 1,
    now,
  );
  const row = db.prepare('SELECT * FROM guardrail_policies WHERE id = ?').get(id) as PolicyRow;
  return toPolicy(row);
}

export function updateGuardrailPolicy(
  id: string,
  patch: Partial<{
    name: string;
    category: PolicyCategory;
    pattern: string;
    action: PolicyAction;
    description: string;
    enabled: boolean;
  }>,
): GuardrailPolicy {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM guardrail_policies WHERE id = ?').get(id) as PolicyRow | undefined;
  if (!existing) throw new AppError(404, 'Guardrail policy not found');

  if (patch.pattern !== undefined) {
    assertSafePolicyRegex(patch.pattern);
  }

  db.prepare(`
    UPDATE guardrail_policies
    SET name = ?, category = ?, pattern = ?, action = ?, description = ?, enabled = ?
    WHERE id = ?
  `).run(
    patch.name !== undefined ? patch.name.trim().slice(0, 120) : existing.name,
    patch.category ?? existing.category,
    patch.pattern !== undefined ? patch.pattern.trim().slice(0, 500) : existing.pattern,
    patch.action ?? existing.action,
    patch.description !== undefined ? patch.description.trim().slice(0, 500) : existing.description,
    patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
    id,
  );

  const row = db.prepare('SELECT * FROM guardrail_policies WHERE id = ?').get(id) as PolicyRow;
  return toPolicy(row);
}

export function deleteGuardrailPolicy(id: string): boolean {
  const db = getDb();
  const res = db.prepare('DELETE FROM guardrail_policies WHERE id = ?').run(id);
  return res.changes > 0;
}

/**
 * Evaluate all enabled risk policies against a task brief, command, or file diff list.
 * Returns the highest-severity triggered action (`allow` < `warn` < `require_approval` < `block`).
 */
export function evaluateTaskPolicy(input: {
  text: string;
  changedFiles?: string[];
}): PolicyEvaluationResult {
  const policies = listGuardrailPolicies().filter((p) => p.enabled && p.action !== 'allow');
  const combined = [input.text, ...(input.changedFiles ?? [])].join('\n');
  const matches: PolicyMatch[] = [];
  let decision: PolicyAction = 'allow';

  for (const policy of policies) {
    try {
      const re = new RegExp(policy.pattern, 'i');
      const m = combined.match(re);
      if (m) {
        matches.push({
          policyId: policy.id,
          name: policy.name,
          category: policy.category,
          action: policy.action,
          description: policy.description,
          matchedText: m[0].slice(0, 120),
        });
        if (ACTION_PRIORITY[policy.action] > ACTION_PRIORITY[decision]) {
          decision = policy.action;
        }
      }
    } catch {
      // Skip invalid user regex safely
    }
  }

  matches.sort((a, b) => ACTION_PRIORITY[b.action] - ACTION_PRIORITY[a.action]);

  return { decision, matches };
}
