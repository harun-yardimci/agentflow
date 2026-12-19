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

const LEGACY_SECRETS_PATTERN = '(\\.env(\\.production|\\.local)?\\b|credentials\\.json|id_rsa|AWS_SECRET_ACCESS_KEY|STRIPE_SECRET_KEY)';
const ANCHORED_SECRETS_PATTERN = '((?:^|[\\s/\'"`])\\.env(\\.production|\\.local)?\\b|credentials\\.json|id_rsa|AWS_SECRET_ACCESS_KEY|STRIPE_SECRET_KEY)';

export function seedGuardrailPolicies(): void {
  const db = getDb();

  // Upgrade legacy built-in pol-secrets-access pattern so `process.env` / `import.meta.env` never false-positive
  try {
    db.prepare(
      "UPDATE guardrail_policies SET pattern = ? WHERE id = 'pol-secrets-access' AND pattern = ?",
    ).run(ANCHORED_SECRETS_PATTERN, LEGACY_SECRETS_PATTERN);
  } catch { /* non-fatal */ }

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
  categories?: PolicyCategory[];
  policiesOverride?: GuardrailPolicy[];
}): PolicyEvaluationResult {
  const basePolicies = input.policiesOverride ?? listGuardrailPolicies();
  const allowedCats = input.categories ? new Set(input.categories) : null;
  const policies = basePolicies.filter(
    (p) => p.enabled && p.action !== 'allow' && (!allowedCats || allowedCats.has(p.category)),
  );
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

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'run_shell_command',
  'command_execution',
  'execute_command',
  'run_command',
  'exec',
  'terminal',
  'sh',
  'zsh',
  'cmd',
  'powershell',
]);

const FILE_PATH_KEYS = new Set([
  'file_path',
  'filepath',
  'path',
  'target_file',
  'targetfile',
  'filename',
  'dest',
  'destination',
  'source',
]);

function extractStringValues(val: unknown, out: string[], depth = 0): void {
  if (depth > 4 || val === null || val === undefined) return;
  if (typeof val === 'string') {
    if (val.trim()) out.push(val);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) extractStringValues(item, out, depth + 1);
    return;
  }
  if (typeof val === 'object') {
    for (const v of Object.values(val as Record<string, unknown>)) {
      extractStringValues(v, out, depth + 1);
    }
  }
}

function extractPathValues(val: unknown, out: string[], depth = 0): void {
  if (depth > 3 || !val || typeof val !== 'object') return;
  if (Array.isArray(val)) {
    for (const item of val) extractPathValues(item, out, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (FILE_PATH_KEYS.has(k.toLowerCase()) && typeof v === 'string' && v.trim()) {
      out.push(v);
    } else if (v && typeof v === 'object') {
      extractPathValues(v, out, depth + 1);
    }
  }
}

/**
 * Inspect a single line from a live CLI stream (`stream-json` from Claude, Codex, or Gemini)
 * for tool invocations (`tool_use`, `command_execution`, `functionCall`) that violate any
 * enabled `block`-severity guardrail policy at runtime.
 */
export function inspectStreamedToolLine(line: string): PolicyMatch | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== '{') return null;
  if (
    !trimmed.includes('tool_use')
    && !trimmed.includes('tool_call')
    && !trimmed.includes('tool_name')
    && !trimmed.includes('command_execution')
    && !trimmed.includes('functionCall')
    && !trimmed.includes('"command"')
  ) {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  // Extract tool invocation strings from Claude, Codex, and Gemini stream-json envelopes.
  // Keep shell commands distinct from file-path-only tool calls (Write/Edit/Read/Grep) so
  // writing documentation/tests mentioning shell commands does not trigger false positives.
  const shellPayloads: string[] = [];
  const filePathPayloads: string[] = [];

  const handleInvocation = (toolNameRaw: string | null, argContainer: unknown, explicitCmd?: string): void => {
    const toolName = (toolNameRaw ?? '').trim().toLowerCase();
    const isShellTool =
      explicitCmd !== undefined
      || toolName === ''
      || SHELL_TOOL_NAMES.has(toolName)
      || toolName.includes('shell')
      || toolName.includes('bash')
      || toolName.includes('command')
      || toolName.includes('terminal');

    if (explicitCmd && explicitCmd.trim()) {
      shellPayloads.push(explicitCmd);
    }
    if (argContainer !== undefined) {
      if (isShellTool) {
        extractStringValues(argContainer, shellPayloads);
      } else {
        // Non-shell tools (Write, Edit, Read, Grep, etc.): only inspect targeted paths against secrets/filesystem rules
        extractPathValues(argContainer, filePathPayloads);
      }
    }
  };

  const collect = (obj: unknown, depth = 0): void => {
    if (!obj || typeof obj !== 'object' || depth > 6) return;
    if (Array.isArray(obj)) {
      for (const el of obj) collect(el, depth + 1);
      return;
    }
    const rec = obj as Record<string, unknown>;
    const t = typeof rec.type === 'string' ? rec.type : '';
    const toolName =
      typeof rec.name === 'string'
        ? rec.name
        : typeof rec.tool_name === 'string'
          ? rec.tool_name
          : null;

    if (t === 'tool_use' || t === 'command_execution' || t === 'tool_call') {
      const explicitCmd = typeof rec.command === 'string' ? rec.command : undefined;
      const argObj = rec.input ?? rec.parameters ?? rec.args ?? rec.arguments;
      handleInvocation(t === 'command_execution' ? 'command_execution' : toolName, argObj, explicitCmd);
    }

    if (rec.functionCall && typeof rec.functionCall === 'object') {
      const fc = rec.functionCall as Record<string, unknown>;
      const fcName = typeof fc.name === 'string' ? fc.name : null;
      handleInvocation(fcName, fc.args ?? fc.arguments ?? fc.parameters);
    }

    if (rec.message) collect(rec.message, depth + 1);
    if (rec.content) collect(rec.content, depth + 1);
    if (rec.item) collect(rec.item, depth + 1);
    if (rec.delta) collect(rec.delta, depth + 1);
    if (rec.event) collect(rec.event, depth + 1);
    if (rec.candidates) collect(rec.candidates, depth + 1);
    if (rec.parts) collect(rec.parts, depth + 1);
  };

  collect(parsed);

  if (shellPayloads.length > 0) {
    const evalRes = evaluateTaskPolicy({ text: shellPayloads.join('\n') });
    if (evalRes.decision === 'block' && evalRes.matches.length > 0) {
      return evalRes.matches[0]!;
    }
  }

  if (filePathPayloads.length > 0) {
    const evalRes = evaluateTaskPolicy({
      text: filePathPayloads.join('\n'),
      categories: ['secrets'],
    });
    if (evalRes.decision === 'block' && evalRes.matches.length > 0) {
      return evalRes.matches[0]!;
    }
  }

  return null;
}
