import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { posix as pathPosix } from 'node:path';
import { getDb } from '../db/connection.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { eventBus } from './event-bus.js';

export type ScopeEnforcementMode = 'off' | 'warn' | 'strict';

export interface ScopeOverlapEdge {
  earlierTaskId: string;
  earlierTaskName: string;
  laterTaskId: string;
  laterTaskName: string;
  stage: number;
  overlappingPaths: string[];
}

export interface ScopeAuditResult {
  ok: boolean;
  mode: ScopeEnforcementMode;
  ownedPaths: string[];
  changedFiles: string[];
  violatingFiles: string[];
  summary: string;
}

/** Files always allowed to be touched as internal orchestration metadata */
const INTERNAL_ALLOWED_PREFIXES = ['.agentflow/'];

/** Shared high-contention files where parallel mutations frequently conflict */
const HOT_SHARED_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'server/db/schema.ts',
  'server/index.ts',
  'src/App.tsx',
  'src/types/index.ts',
  'src/lib/api.ts',
]);

export function getScopeEnforcementMode(): ScopeEnforcementMode {
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT value FROM settings WHERE key = 'scope_enforcement'")
      .get() as { value: string } | undefined;
    if (row?.value === 'strict' || row?.value === 'off' || row?.value === 'warn') {
      return row.value;
    }
    return 'warn';
  } catch {
    return 'warn';
  }
}

function hasParentTraversal(raw: string): boolean {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned) return false;
  const normalized = pathPosix.normalize(cleaned);
  return normalized === '..' || normalized.startsWith('../');
}

export function normalizeScopePath(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/');
  if (!cleaned) return '';
  const trailingSlash = cleaned.endsWith('/') && cleaned.length > 1;
  const normalized = pathPosix.normalize(cleaned);
  if (normalized === '.') return '.';
  if (normalized === '..' || normalized.startsWith('../')) return '';
  const stripped = normalized.replace(/^\.\//, '');
  return trailingSlash && !stripped.endsWith('/') ? `${stripped}/` : stripped;
}

function globToRegex(pattern: string): RegExp {
  // Collapse redundant star chains to eliminate ReDoS backtracking
  let collapsed = pattern
    .replace(/\*{3,}/g, '**')
    .replace(/(?:\/\*\*){2,}/g, '/**');

  // Cap total wildcard groups to 6 for guaranteed linear-time evaluation
  let wildcardCount = 0;
  collapsed = collapsed.replace(/\*\*|\*/g, (tok) => {
    wildcardCount += 1;
    return wildcardCount <= 6 ? tok : '';
  });

  const escaped = collapsed
    .replace(/[.+^${}()|[\]\\?]/g, '\\$&')
    .replace(/^\*\*\//, '::LEAD_GLOB::')
    .replace(/\/\*\*\//g, '::MID_GLOB::')
    .replace(/\/\*\*$/, '::TRAIL_GLOB::')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::LEAD_GLOB::/g, '(?:.*/)?')
    .replace(/::MID_GLOB::/g, '(?:/.*)?/')
    .replace(/::TRAIL_GLOB::/g, '(?:/.*)?')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

/** Check if a concrete workspace file path falls within an ownedPaths allowlist */
export function fileMatchesOwnedPaths(filePath: string, ownedPaths: string[]): boolean {
  if (hasParentTraversal(filePath)) return false;
  const cleanFile = normalizeScopePath(filePath);
  if (!cleanFile) return true;
  if (INTERNAL_ALLOWED_PREFIXES.some((prefix) => cleanFile.startsWith(prefix))) {
    return true;
  }
  if (ownedPaths.length === 0) return true;

  for (const rawPattern of ownedPaths) {
    if (hasParentTraversal(rawPattern)) continue;
    const pattern = normalizeScopePath(rawPattern);
    if (!pattern) continue;
    if (pattern === '*' || pattern === '**' || pattern === '.') return true;

    if (pattern.includes('*')) {
      if (globToRegex(pattern).test(cleanFile)) return true;
      continue;
    }

    // Directory prefix match (e.g. `server/routes/` or `server/routes`)
    const dirPrefix = pattern.endsWith('/') ? pattern : `${pattern}/`;
    if (cleanFile === pattern || cleanFile.startsWith(dirPrefix)) {
      return true;
    }
  }

  return false;
}

/** Determine whether two ownedPath entries can touch overlapping files */
export function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizeScopePath(aRaw);
  const b = normalizeScopePath(bRaw);
  if (!a || !b) return false;
  if (a === '*' || b === '*' || a === '**' || b === '**') return true;
  if (a === b) return true;

  const aBase = a.replace(/\/\*+$/, '').replace(/\/$/, '');
  const bBase = b.replace(/\/\*+$/, '').replace(/\/$/, '');
  if (!aBase || !bBase) return true;

  if (aBase === bBase) return true;
  if (aBase.startsWith(`${bBase}/`) || bBase.startsWith(`${aBase}/`)) return true;

  if (a.includes('*') && globToRegex(a).test(bBase)) return true;
  if (b.includes('*') && globToRegex(b).test(aBase)) return true;

  return false;
}

export function isHotSharedFile(pathStr: string): boolean {
  const clean = normalizeScopePath(pathStr);
  return HOT_SHARED_FILES.has(clean);
}

function parseOwnedPaths(jsonStr: string | null | undefined): string[] {
  if (!jsonStr) return [];
  try {
    const parsed = JSON.parse(jsonStr) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

/** BFS reachability check to guarantee adding edge (laterTask -> earlierTask) cannot create a cycle */
function hasDependencyPath(
  adj: Map<string, Set<string>>,
  fromId: string,
  targetId: string,
): boolean {
  const visited = new Set<string>();
  const queue = [fromId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === targetId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const next = adj.get(cur);
    if (next) {
      for (const n of next) {
        if (!visited.has(n)) queue.push(n);
      }
    }
  }
  return false;
}

/**
 * Conflict-Aware Scheduler (AgentFlow 3.0):
 * Scans queued tasks within each stage of a pipeline. Whenever two sibling tasks share
 * overlapping `ownedPaths` (e.g. both modify `server/db/` or `package.json`), injects a
 * cycle-safe dependency edge so the later task runs sequentially after the earlier one,
 * preventing merge conflicts before they happen.
 */
export function serializeOverlappingTasks(pipelineId: string): ScopeOverlapEdge[] {
  const db = getDb();
  const tasks = db
    .prepare(`
      SELECT id, name, stage, sort_order, owned_paths_json
      FROM tasks
      WHERE pipeline_id = ? AND status = 'queued' AND archived_at IS NULL
      ORDER BY stage ASC, sort_order ASC, id ASC
    `)
    .all(pipelineId) as Array<{
      id: string;
      name: string;
      stage: number;
      sort_order: number;
      owned_paths_json: string | null;
    }>;

  if (tasks.length < 2) return [];

  const allTaskIds = (
    db.prepare('SELECT id FROM tasks WHERE pipeline_id = ?').all(pipelineId) as Array<{ id: string }>
  ).map((r) => r.id);

  // Build current dependency adjacency: task -> depends_on_task_ids
  const adj = new Map<string, Set<string>>();
  if (allTaskIds.length > 0) {
    const depRows = db
      .prepare(`SELECT task_id, depends_on_task_id FROM task_deps WHERE task_id IN (${allTaskIds.map(() => '?').join(',')})`)
      .all(...allTaskIds) as Array<{ task_id: string; depends_on_task_id: string }>;
    for (const d of depRows) {
      let set = adj.get(d.task_id);
      if (!set) {
        set = new Set();
        adj.set(d.task_id, set);
      }
      set.add(d.depends_on_task_id);
    }
  }

  // Group queued tasks by stage
  const byStage = new Map<number, typeof tasks>();
  for (const t of tasks) {
    const list = byStage.get(t.stage) ?? [];
    list.push(t);
    byStage.set(t.stage, list);
  }

  const injected: ScopeOverlapEdge[] = [];
  const insertDep = db.prepare('INSERT OR IGNORE INTO task_deps (task_id, depends_on_task_id) VALUES (?, ?)');
  const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');

  db.transaction(() => {
    for (const [stage, stageTasks] of byStage.entries()) {
      for (let i = 0; i < stageTasks.length; i++) {
        const earlier = stageTasks[i]!;
        const earlierPaths = parseOwnedPaths(earlier.owned_paths_json);
        if (earlierPaths.length === 0) continue;

        for (let j = i + 1; j < stageTasks.length; j++) {
          const later = stageTasks[j]!;
          const laterPaths = parseOwnedPaths(later.owned_paths_json);
          if (laterPaths.length === 0) continue;

          // Skip if already ordered in either direction
          if (
            hasDependencyPath(adj, later.id, earlier.id)
            || hasDependencyPath(adj, earlier.id, later.id)
          ) {
            continue;
          }

          const overlapping: string[] = [];
          for (const ep of earlierPaths) {
            for (const lp of laterPaths) {
              if (pathsOverlap(ep, lp)) {
                overlapping.push(ep === lp ? ep : `${ep} ↔ ${lp}`);
              }
            }
          }

          if (overlapping.length > 0) {
            insertDep.run(later.id, earlier.id);
            let set = adj.get(later.id);
            if (!set) {
              set = new Set();
              adj.set(later.id, set);
            }
            set.add(earlier.id);

            const edge: ScopeOverlapEdge = {
              earlierTaskId: earlier.id,
              earlierTaskName: earlier.name,
              laterTaskId: later.id,
              laterTaskName: later.name,
              stage,
              overlappingPaths: [...new Set(overlapping)],
            };
            injected.push(edge);

            insertLog.run(
              pipelineId,
              logTimestamp(),
              'info',
              `[Scheduler] Auto-serialized '${later.name}' after '${earlier.name}' (overlapping scope: ${edge.overlappingPaths.slice(0, 3).join(', ')})`,
            );
          }
        }
      }
    }
  })();

  return injected;
}

/** Collect modified, staged, untracked, and branch-ahead files in a git worktree */
function collectChangedFiles(workingDir: string, baseRef?: string | null): string[] {
  if (!workingDir || !existsSync(workingDir)) return [];
  const files = new Set<string>();

  try {
    // 1. Uncommitted working tree changes (staged, unstaged, untracked)
    const porcelain = execFileSync('git', ['-c', 'core.quotePath=false', 'status', '--porcelain', '-uall'], {
      cwd: workingDir,
      stdio: 'pipe',
      maxBuffer: 4 * 1024 * 1024,
    }).toString();
    for (const line of porcelain.split('\n')) {
      if (line.length < 4) continue;
      let pathPart = line.slice(3).trim();
      const arrowIdx = pathPart.indexOf(' -> ');
      if (arrowIdx >= 0) pathPart = pathPart.slice(arrowIdx + 4).trim();
      if (pathPart) {
        const normalized = normalizeScopePath(pathPart);
        if (normalized) files.add(normalized);
      }
    }
  } catch {
    return [];
  }

  // 2. Commits ahead of baseRef (if provided and resolvable)
  if (baseRef) {
    try {
      const committed = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', `${baseRef}...HEAD`], {
        cwd: workingDir,
        stdio: 'pipe',
        maxBuffer: 4 * 1024 * 1024,
      }).toString();
      for (const line of committed.split('\n')) {
        const clean = normalizeScopePath(line);
        if (clean) files.add(clean);
      }
    } catch { /* baseRef may not exist in single-commit test repos */ }
  }

  return Array.from(files);
}

/**
 * Post-run Scope Audit:
 * Checks whether the agent stayed inside its declared `ownedPaths`.
 * - `off`: always passes
 * - `warn`: logs warning & emits `scope:violation` without failing task
 * - `strict`: flags `ok: false` so TaskRunner halts completion & requires review/fix
 */
export function auditTaskScope(input: {
  pipelineId: string;
  taskId: string;
  taskName: string;
  workingDir: string;
  ownedPaths: string[];
  baseRef?: string | null;
  modeOverride?: ScopeEnforcementMode;
}): ScopeAuditResult {
  const mode = input.modeOverride ?? getScopeEnforcementMode();
  if (mode === 'off' || input.ownedPaths.length === 0) {
    return {
      ok: true,
      mode,
      ownedPaths: input.ownedPaths,
      changedFiles: [],
      violatingFiles: [],
      summary: 'Scope audit skipped (disabled or no ownedPaths declared).',
    };
  }

  const changedFiles = collectChangedFiles(input.workingDir, input.baseRef);
  const violatingFiles = changedFiles.filter((f) => !fileMatchesOwnedPaths(f, input.ownedPaths));

  if (violatingFiles.length === 0) {
    return {
      ok: true,
      mode,
      ownedPaths: input.ownedPaths,
      changedFiles,
      violatingFiles: [],
      summary: `All ${changedFiles.length} modified file(s) stayed within ownedPaths.`,
    };
  }

  const summary = `Out-of-scope file mutations (${violatingFiles.length}): ${violatingFiles.slice(0, 6).join(', ')}`;

  eventBus.emit('scope:violation', {
    taskId: input.taskId,
    pipelineId: input.pipelineId,
    taskName: input.taskName,
    status: mode === 'strict' ? 'blocked' : 'running',
    mode,
    violatingFiles,
    ownedPaths: input.ownedPaths,
  });

  return {
    ok: mode !== 'strict',
    mode,
    ownedPaths: input.ownedPaths,
    changedFiles,
    violatingFiles,
    summary,
  };
}
