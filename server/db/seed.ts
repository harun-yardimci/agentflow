import type Database from 'better-sqlite3';

const AGENTS = [
  { id: 'research',  name: 'Scout',           title: 'Research Analyst',     icon: '🔍', avatar_seed: 'Scout',     default_model: 'gemini:4-neon',     escalation_model: 'gemini:4-carbon', prompt: 'You are a research specialist. Analyze the given topic, identify market trends, competitors, and key insights. Output structured findings in markdown.' },
  { id: 'product',   name: 'Compass',         title: 'Product Owner',        icon: '📋', avatar_seed: 'Compass',   default_model: 'claude:sonnet',     escalation_model: 'claude:opus',     prompt: 'You are an experienced product manager. Create a concise PRD with user stories, feature priorities, and success metrics.' },
  { id: 'architect', name: 'Atlas',           title: 'Systems Architect',    icon: '🏗️', avatar_seed: 'Atlas',     default_model: 'claude:sonnet',     escalation_model: 'claude:opus',     prompt: 'You are a software architect. Design system architecture, choose appropriate tech stack, define API contracts and database schemas.' },
  { id: 'designer',  name: 'Pixel',           title: 'UI/UX Designer',       icon: '🎨', avatar_seed: 'Pixel',     default_model: 'claude:sonnet',     escalation_model: 'claude:opus',     prompt: 'You are a UI/UX designer. Create detailed design specifications including component hierarchy, color system, and interaction patterns.' },
  { id: 'developer', name: 'Forge',           title: 'Senior Developer',     icon: '💻', avatar_seed: 'Forge',     default_model: 'codex:gpt-6.2-sol', escalation_model: 'codex:gpt-6.3-astra', prompt: 'You are a senior full-stack developer. Write production-ready code based on the design spec. Include error handling and tests.' },
  { id: 'seo',       name: 'Beacon',          title: 'SEO Specialist',       icon: '📈', avatar_seed: 'Beacon',    default_model: 'gemini:4-neon',     escalation_model: 'claude:sonnet',   prompt: 'You are an SEO specialist. Optimize content for search engines: meta tags, structured data, keyword placement.' },
  { id: 'content',   name: 'Quill',           title: 'Content Writer',       icon: '✍️', avatar_seed: 'Quill',     default_model: 'gemini:4-hydrogen', escalation_model: 'claude:sonnet',   prompt: 'You are a copywriter. Write compelling, conversion-focused content. Match brand voice and include CTAs.' },
  { id: 'qa',        name: 'Sentinel',        title: 'QA Engineer',          icon: '🧪', avatar_seed: 'Sentinel',  default_model: 'claude:sonnet',     escalation_model: 'claude:opus',     prompt: 'You are a QA engineer. Review outputs for quality, consistency, and correctness. Identify issues and suggest improvements.' },
  { id: 'deploy',    name: 'Rocket',          title: 'DevOps Engineer',      icon: '🚀', avatar_seed: 'Rocket',    default_model: 'codex:gpt-6.2-sol', escalation_model: 'claude:opus',     prompt: 'You are a DevOps engineer. Handle deployment pipeline: build, test, deploy to staging then production.' },
];

const PROVIDERS = [
  { id: 'claude', label: 'Claude', color: '#D97706', bg: '#1C1208', cli_command: 'claude', sort_order: 0 },
  { id: 'gemini', label: 'Gemini', color: '#3B82F6', bg: '#08111F', cli_command: 'gemini', sort_order: 1 },
  { id: 'codex',  label: 'Codex',  color: '#22C55E', bg: '#071710', cli_command: 'codex',  sort_order: 2 },
  { id: 'antigravity', label: 'Antigravity', color: '#8B5CF6', bg: '#120A20', cli_command: 'agy', sort_order: 3 },
];

interface ModelDef {
  id: string;
  provider: string;
  label: string;
  color: string;
  bg: string;
  cost_per_1k: number;
  cli_flag: string;
  sort_order: number;
  // Omitted means selectable. Set to 0 to ship a tier greyed out (e.g. while a
  // provider-side outage makes it unusable).
  enabled?: number;
  // Set to 1 for a superseded version of a tier. Still selectable, but the picker
  // folds it behind "show older versions" so the default list stays short.
  legacy?: number;
}

const MODEL_DEFS: ModelDef[] = [
  // ─── Claude (Anthropic 5.x flagship lineup) ───
  { id: 'claude:fable',         provider: 'claude', label: 'Claude Fable 5.2',          color: '#D97706', bg: '#1C1208', cost_per_1k: 0.050, cli_flag: 'claude-fable-5-2',          sort_order: 0 },
  { id: 'claude:opus',          provider: 'claude', label: 'Claude Opus 5.5',           color: '#D97706', bg: '#1C1208', cost_per_1k: 0.075, cli_flag: 'claude-opus-5-5',           sort_order: 1 },
  { id: 'claude:sonnet',        provider: 'claude', label: 'Claude Sonnet 5.5',         color: '#D97706', bg: '#1C1208', cost_per_1k: 0.015, cli_flag: 'claude-sonnet-5-5',         sort_order: 2 },
  { id: 'claude:haiku',         provider: 'claude', label: 'Claude Haiku 5.5',          color: '#D97706', bg: '#1C1208', cost_per_1k: 0.001, cli_flag: 'claude-haiku-5-5',          sort_order: 3 },
  { id: 'claude:fable-legacy',  provider: 'claude', label: 'Claude Fable 5.1 (Legacy)', color: '#D97706', bg: '#1C1208', cost_per_1k: 0.050, cli_flag: 'claude-fable-5-1',          sort_order: 4, legacy: 1 },
  { id: 'claude:opus-legacy',   provider: 'claude', label: 'Claude Opus 5 (Legacy)',    color: '#D97706', bg: '#1C1208', cost_per_1k: 0.075, cli_flag: 'claude-opus-5',             sort_order: 5, legacy: 1 },
  { id: 'claude:sonnet-legacy', provider: 'claude', label: 'Claude Sonnet 5 (Legacy)',  color: '#D97706', bg: '#1C1208', cost_per_1k: 0.015, cli_flag: 'claude-sonnet-5',           sort_order: 6, legacy: 1 },
  { id: 'claude:haiku-legacy',  provider: 'claude', label: 'Claude Haiku 4.5 (Legacy)', color: '#D97706', bg: '#1C1208', cost_per_1k: 0.001, cli_flag: 'claude-haiku-4-5-20251001', sort_order: 7, legacy: 1 },

  // ─── Google Gemini (Gemini 4 + 3.x lineup) ───
  { id: 'gemini:4-carbon',   provider: 'gemini', label: 'Gemini 4 Carbon',         color: '#3B82F6', bg: '#08111F', cost_per_1k: 0.012,   cli_flag: 'gemini-4-carbon',         sort_order: 0 },
  { id: 'gemini:4-neon',     provider: 'gemini', label: 'Gemini 4 Neon',           color: '#3B82F6', bg: '#08111F', cost_per_1k: 0.006,   cli_flag: 'gemini-4-neon',           sort_order: 1 },
  { id: 'gemini:4-hydrogen', provider: 'gemini', label: 'Gemini 4 Hydrogen',       color: '#3B82F6', bg: '#08111F', cost_per_1k: 0.0015,  cli_flag: 'gemini-4-hydrogen',       sort_order: 2 },
  { id: 'gemini:3.8-flash',  provider: 'gemini', label: 'Gemini 3.8 Flash',        color: '#3B82F6', bg: '#08111F', cost_per_1k: 0.0008,  cli_flag: 'gemini-3.8-flash',        sort_order: 3 },
  { id: 'gemini:3.1-pro',    provider: 'gemini', label: 'Gemini 3.1 Pro',          color: '#3B82F6', bg: '#08111F', cost_per_1k: 0.0025,  cli_flag: 'gemini-3.1-pro-preview',  sort_order: 4 },
  { id: 'gemini:2.5-pro',    provider: 'gemini', label: 'Gemini 2.5 Pro (Legacy)', color: '#3B82F6', bg: '#08111F', cost_per_1k: 0.00125, cli_flag: 'gemini-2.5-pro',          sort_order: 5, legacy: 1 },
  { id: 'gemini:2.5-flash',  provider: 'gemini', label: 'Gemini 2.5 Flash (Legacy)', color: '#3B82F6', bg: '#08111F', cost_per_1k: 0.0003, cli_flag: 'gemini-2.5-flash',       sort_order: 6, legacy: 1 },

  // ─── OpenAI Codex (GPT-6.3 / 6.2 / 6.1 product tiers) ───
  { id: 'codex:gpt-6.3-astra', provider: 'codex', label: 'GPT 6.3 Astra',  color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-6.3-astra', sort_order: 0 },
  { id: 'codex:gpt-6.2-sol',   provider: 'codex', label: 'GPT 6.2 Sol',    color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-6.2-sol',   sort_order: 1 },
  { id: 'codex:gpt-6.2-astra', provider: 'codex', label: 'GPT 6.2 Astra',  color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-6.2-astra', sort_order: 2 },
  { id: 'codex:gpt-6.1-terra', provider: 'codex', label: 'GPT 6.1 Terra',  color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-6.1-terra', sort_order: 3 },
  { id: 'codex:gpt-6.1-sol',   provider: 'codex', label: 'GPT 6.1 Sol',    color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-6.1-sol',   sort_order: 4 },
  { id: 'codex:gpt-6-astra',   provider: 'codex', label: 'GPT 6 Astra',    color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-6-astra',   sort_order: 5, legacy: 1 },
  { id: 'codex:gpt-6-sol',     provider: 'codex', label: 'GPT 6 Sol',      color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-6-sol',     sort_order: 6, legacy: 1 },
  { id: 'codex:gpt-6-luna',    provider: 'codex', label: 'GPT 6 Luna',     color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-6-luna',    sort_order: 7, legacy: 1 },
  { id: 'codex:gpt-5.6-sol',   provider: 'codex', label: 'GPT 5.6 Sol',    color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-5.6-sol',   sort_order: 8, legacy: 1 },
  { id: 'codex:gpt-5.6-terra', provider: 'codex', label: 'GPT 5.6 Terra',  color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-5.6-terra', sort_order: 9, legacy: 1 },
  { id: 'codex:gpt-5.6-luna',  provider: 'codex', label: 'GPT 5.6 Luna',   color: '#22C55E', bg: '#071710', cost_per_1k: 0,      cli_flag: 'gpt-5.6-luna',  sort_order: 10, legacy: 1 },
  { id: 'codex:gpt-5.5',       provider: 'codex', label: 'GPT 5.5',        color: '#22C55E', bg: '#071710', cost_per_1k: 0.030,  cli_flag: 'gpt-5.5',       sort_order: 11, legacy: 1 },
  { id: 'codex:gpt-5.4',       provider: 'codex', label: 'GPT 5.4',        color: '#22C55E', bg: '#071710', cost_per_1k: 0.015,  cli_flag: 'gpt-5.4',       sort_order: 12, legacy: 1 },
  { id: 'codex:gpt-5.4-mini',  provider: 'codex', label: 'GPT 5.4 Mini',   color: '#22C55E', bg: '#071710', cost_per_1k: 0.0045, cli_flag: 'gpt-5.4-mini',  sort_order: 13, legacy: 1 },

  // ─── Antigravity (`agy`) — Gemini 4 + Claude 5.5 high-effort families ───
  { id: 'antigravity:gemini-4-neon',     provider: 'antigravity', label: 'Gemini 4 Neon',          color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'gemini-4-neon-high',     sort_order: 0 },
  { id: 'antigravity:gemini-4-carbon',   provider: 'antigravity', label: 'Gemini 4 Carbon',        color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'gemini-4-carbon-high',   sort_order: 1 },
  { id: 'antigravity:gemini-4-hydrogen', provider: 'antigravity', label: 'Gemini 4 Hydrogen',      color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'gemini-4-hydrogen-high', sort_order: 2 },
  { id: 'antigravity:claude-opus-5-5',   provider: 'antigravity', label: 'Claude Opus 5.5 (agy)',  color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'claude-opus-5-5-high',   sort_order: 3 },
  { id: 'antigravity:claude-sonnet-5-5', provider: 'antigravity', label: 'Claude Sonnet 5.5 (agy)', color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'claude-sonnet-5-5-high', sort_order: 4 },
  { id: 'antigravity:gemini-3.8-flash',  provider: 'antigravity', label: 'Gemini 3.8 Flash',       color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'gemini-3.8-flash-high',  sort_order: 5, legacy: 1 },
  { id: 'antigravity:gemini-3.7-flash',  provider: 'antigravity', label: 'Gemini 3.7 Flash',       color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'gemini-3.7-flash-high',  sort_order: 6, legacy: 1 },
  { id: 'antigravity:gemini-3.1-pro',    provider: 'antigravity', label: 'Gemini 3.1 Pro',         color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'gemini-3.1-pro-high',    sort_order: 7, legacy: 1 },
  { id: 'antigravity:gemini-3.6-flash',  provider: 'antigravity', label: 'Gemini 3.6 Flash',       color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'gemini-3.6-flash-high',  sort_order: 8, legacy: 1 },
  { id: 'antigravity:gemini-3.5-flash',  provider: 'antigravity', label: 'Gemini 3.5 Flash',       color: '#8B5CF6', bg: '#120A20', cost_per_1k: 0, cli_flag: 'gemini-3.5-flash-high',  sort_order: 9, legacy: 1 },
];

const DEFAULT_SETTINGS = [
  { key: 'port', value: '3100' },
  { key: 'execution_mode', value: 'cli' },
  { key: 'max_parallel_tasks', value: '5' },
  { key: 'default_task_timeout_ms', value: '1800000' },
  { key: 'breakdown_timeout_ms', value: '600000' },
  { key: 'cli_skip_permissions', value: 'true' },
  { key: 'log_retention_days', value: '30' },
  { key: 'worktree_isolation', value: 'true' },
  { key: 'max_iterations', value: '3' },
  { key: 'max_retries', value: '2' },
  { key: 'pre_run_hook', value: '' },
  { key: 'post_run_hook', value: '' },
  { key: 'setup_completed', value: 'false' },
  { key: 'working_directory', value: '' },
  { key: 'approval_mode', value: 'manual' },
  { key: 'auto_spawn_follow_ups', value: 'false' },
  { key: 'max_spawned_tasks_per_completion', value: '10' },
  // AgentFlow 3.0 autonomous factory defaults
  { key: 'durable_auto_resume', value: 'true' },
  { key: 'cross_provider_failover', value: 'true' },
  { key: 'scope_enforcement', value: 'warn' },
  { key: 'agent_sandbox_enabled', value: 'false' },
  { key: 'agent_sandbox_image', value: 'agentflow-sandbox:3.0' },
  { key: 'dynamic_replanning', value: 'true' },
  { key: 'auto_verification_gates', value: 'true' },
  { key: 'auto_review_gate', value: 'true' },
];

export function seedDatabase(db: Database.Database): void {
  // Always ensure default settings exist (INSERT OR IGNORE — safe for existing DBs)
  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  );
  for (const setting of DEFAULT_SETTINGS) {
    insertSetting.run(setting.key, setting.value);
  }

  // Always seed providers & models (INSERT OR IGNORE — safe for existing DBs)
  const insertProvider = db.prepare(
    'INSERT OR IGNORE INTO providers (id, label, color, bg, cli_command, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
  );
  for (const p of PROVIDERS) {
    insertProvider.run(p.id, p.label, p.color, p.bg, p.cli_command, p.sort_order);
  }

  const insertModel = db.prepare(
    'INSERT OR IGNORE INTO models (id, provider, label, color, bg, cost_per_1k, cli_flag, sort_order, enabled, legacy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (const m of MODEL_DEFS) {
    insertModel.run(m.id, m.provider, m.label, m.color, m.bg, m.cost_per_1k, m.cli_flag, m.sort_order, m.enabled ?? 1, m.legacy ?? 0);
  }

  // Note: built-in model upgrades for existing DBs are applied via guarded one-time
  // migrations in schema.ts so user edits & CLI discovery results are preserved.

  // Remove only the superseded built-in Codex entries after legacy usage has
  // frozen its historical labels and pricing. User-created models stay intact.
  db.prepare(
    "DELETE FROM models WHERE id IN ('codex:codex-1', 'codex:o4-mini', 'codex:o3')",
  ).run();

  // Seed the starter crew (Scout, Compass, Atlas, ...) on first run only.
  // No demo pipelines — a fresh install opens an empty board.
  const agentCount = db.prepare('SELECT COUNT(*) as count FROM agents').get() as { count: number };
  if (agentCount.count > 0) {
    // Backfill default escalation_model for starter crew members that don't have one set yet
    const backfillEscalation = db.prepare(
      'UPDATE agents SET escalation_model = ? WHERE id = ? AND escalation_model IS NULL'
    );
    for (const agent of AGENTS) {
      backfillEscalation.run(agent.escalation_model, agent.id);
    }
    return;
  }

  const insertAgent = db.prepare(
    'INSERT INTO agents (id, name, icon, title, avatar_seed, default_model, escalation_model, prompt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );

  const seedAgents = db.transaction(() => {
    for (const agent of AGENTS) {
      insertAgent.run(agent.id, agent.name, agent.icon, agent.title, agent.avatar_seed, agent.default_model, agent.escalation_model, agent.prompt);
    }
  });

  seedAgents();
}
