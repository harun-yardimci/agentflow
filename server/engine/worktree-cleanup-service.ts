import { execFileSync } from 'child_process';
import { existsSync, lstatSync, realpathSync } from 'fs';
import { join, resolve } from 'path';
import { setTimeout as delay } from 'node:timers/promises';
import { getDb } from '../db/connection.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { getGitRoot } from './worktree-manager.js';

/** Run a command with argv array (no shell) to avoid injection via refs/args. */
function run(command: string, args: string[], cwd?: string): string {
  return execFileSync(command, args, { cwd, stdio: 'pipe' }).toString();
}

const ARCHIVE_RETENTION_DAYS = 5;
const COMPLETED_RETENTION_DAYS = 1;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 1_500;
interface CleanupCandidateRow {
  id: string;
  pipeline_id: string;
  name: string;
  status: string;
  archived_at: string | null;
  finished_at: string | null;
  worktree_path: string | null;
  working_dir: string | null;
  pipeline_working_dir: string | null;
  pipeline_git_branch: string | null;
  worktree_status: string | null;
}

export interface WorktreeCleanupResult {
  blockedDirty: number;
  cleaned: number;
  dockerImagesCleaned: number;
  eligible: number;
  blocked: number;
  missingPathCleaned: number;
  notMerged: number;
  scanned: number;
  skipped: number;
  tooRecent: number;
}

interface WorktreeRemovalTarget {
  id: string;
  projectDir: string;
  worktreePath: string | null;
}

function getMainBranch(cwd: string): string {
  try {
    const branches = run('git', ['branch', '--list', 'main', 'master'], cwd).trim();
    if (branches.includes('main')) return 'main';
    if (branches.includes('master')) return 'master';
  } catch {
    // Best effort fallback below.
  }

  return 'main';
}

function getPipelineBaseBranch(row: CleanupCandidateRow, gitRoot: string): string {
  const configuredBranch = row.pipeline_git_branch?.trim();
  if (configuredBranch) {
    return configuredBranch;
  }

  return getMainBranch(gitRoot);
}

function isPastRetention(row: CleanupCandidateRow, nowMs: number): boolean {
  const timestamp = row.archived_at ?? row.finished_at;
  if (!timestamp) return false;
  const days = row.archived_at === null ? COMPLETED_RETENTION_DAYS : ARCHIVE_RETENTION_DAYS;
  return nowMs - Date.parse(timestamp) >= days * 86_400_000;
}

// Restrict scheduled deletion to the original checkout and exact local refs.
// Missing refs, a detached HEAD or an unreadable status all fail closed.
function isMergedCheckout(row: CleanupCandidateRow, root: string, path: string): boolean {
  const branch = `refs/heads/task/${row.id}`;
  const base = `refs/heads/${getPipelineBaseBranch(row, root)}`;
  if (branch === base || realpathSync(path) !== join(realpathSync(root), '.agentflow', 'worktrees', `task-${row.id}`)) return false;
  if (run('git', ['symbolic-ref', 'HEAD'], path).trim() !== branch) return false;
  try {
    run('git', ['merge-base', '--is-ancestor', branch, base], root);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

function hasLocalFiles(root: string, path: string): boolean {
  const entries = run('git', ['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=normal'], path);
  return entries.split('\0').some((entry) => {
    if (!entry) return false;
    // createWorktree links the project's dependencies. Allow only that precise symlink.
    if (entry !== '!! node_modules' && entry !== '?? node_modules') return true;
    const link = join(path, 'node_modules');
    return !lstatSync(link).isSymbolicLink() || realpathSync(link) !== realpathSync(join(root, 'node_modules'));
  });
}

function logPipelineEvent(
  pipelineId: string,
  type: 'info' | 'warning',
  message: string,
): void {
  const db = getDb();
  db.prepare(
    'INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)',
  ).run(pipelineId, logTimestamp(), type, message);
}

function removeWorktreeByPath(projectDir: string, worktreePath: string): void {
  const gitRoot = getGitRoot(projectDir);
  run('git', ['worktree', 'remove', worktreePath, '--force'], gitRoot);
  run('git', ['worktree', 'prune'], gitRoot);
}

function listTaskDockerImages(taskId: string): string[] {
  try {
    const output = run('docker', ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']);
    const prefix = `task-${taskId}-`;

    return output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .filter((line) => !line.startsWith('<none>:'))
      .filter((line) => line.startsWith(prefix));
  } catch {
    return [];
  }
}

function taskDockerImageHasContainers(imageRef: string): boolean {
  try {
    const output = run('docker', ['ps', '-a', '--filter', `ancestor=${imageRef}`, '-q']).trim();

    return output.length > 0;
  } catch {
    return true;
  }
}

function cleanupTaskDockerImagesNow(taskId: string): number {
  const imageRefs = listTaskDockerImages(taskId);
  let removed = 0;

  for (const imageRef of imageRefs) {
    if (taskDockerImageHasContainers(imageRef)) {
      continue;
    }

    try {
      run('docker', ['image', 'rm', imageRef]);
      removed += 1;
    } catch {
      // Best effort cleanup only.
    }
  }

  return removed;
}

export function cleanupTaskWorktreeNow(target: WorktreeRemovalTarget): number {
  const worktreePath = target.worktreePath?.trim();
  if (worktreePath && existsSync(worktreePath)) {
    removeWorktreeByPath(target.projectDir, worktreePath);
  }

  return cleanupTaskDockerImagesNow(target.id);
}

export async function runWorktreeCleanup(): Promise<WorktreeCleanupResult> {
  const db = getDb();
  const query = `
    SELECT
      t.id,
      t.pipeline_id,
      t.name,
      t.status,
      t.archived_at,
      (SELECT MAX(r.completed_at) FROM execution_runs r WHERE r.task_id = t.id) AS finished_at,
      t.worktree_path,
      t.working_dir,
      p.working_dir AS pipeline_working_dir,
      p.git_branch AS pipeline_git_branch,
      t.worktree_status
    FROM tasks t
    JOIN pipelines p ON p.id = t.pipeline_id
    WHERE t.worktree_path IS NOT NULL
      AND t.status != 'running'
      AND NOT EXISTS (
        SELECT 1 FROM tasks other WHERE other.id != t.id AND other.worktree_path = t.worktree_path
      )
      AND (t.archived_at IS NOT NULL OR (t.status = 'completed' AND p.status = 'completed'))
      AND NOT EXISTS (SELECT 1 FROM execution_runs r WHERE r.task_id = t.id AND r.status = 'running')
  `;
  const candidates = db.prepare(query).all() as CleanupCandidateRow[];
  const refresh = db.prepare(`${query} AND t.id = ?`);

  const nowMs = Date.now();
  let cleaned = 0;
  let blockedDirty = 0;
  let blocked = 0;
  let dockerImagesCleaned = 0;
  let eligible = 0;
  let missingPathCleaned = 0;
  let notMerged = 0;
  let tooRecent = 0;

  const markCleaned = db.prepare(`
    UPDATE tasks SET worktree_path = NULL,
      worktree_status = CASE WHEN worktree_status IN ('merged', 'merged_with_parent')
                             THEN worktree_status ELSE ? END WHERE id = ?
  `);
  const markBlockedDirty = db.prepare(
    'UPDATE tasks SET worktree_status = ? WHERE id = ?',
  );

  for (const candidate of candidates) {
    if (!isPastRetention(candidate, nowMs)) {
      tooRecent += 1;
      continue;
    }

    // Allow retries and follow-ups between checkouts, then recheck eligibility.
    await delay(0);
    const row = refresh.get(candidate.id) as CleanupCandidateRow | undefined;
    if (!row || !isPastRetention(row, nowMs) || row.worktree_path !== candidate.worktree_path) {
      tooRecent += 1;
      continue;
    }
    const path = row.worktree_path?.trim();
    const project = row.working_dir?.trim() || row.pipeline_working_dir?.trim();
    if (!project || !path || !/^[A-Za-z0-9_-]+$/.test(row.id)) {
      blocked += 1;
      continue;
    }

    try {
      const root = getGitRoot(project);
      const expected = (dir: string) => join(dir, '.agentflow', 'worktrees', `task-${row.id}`);
      if (![expected(root), expected(resolve(project))].includes(resolve(path)) || !existsSync(join(root, '.git'))) {
        blocked += 1;
        continue;
      }
      if (!existsSync(path)) {
        markCleaned.run('cleaned_missing_path', row.id);
        missingPathCleaned += 1;
        continue;
      }
      if (!isMergedCheckout(row, root, path)) {
        notMerged += 1;
        continue;
      }
      eligible += 1;
      if (hasLocalFiles(root, path)) {
        if (row.worktree_status !== 'cleanup_blocked_dirty') {
          if (row.worktree_status !== 'merged' && row.worktree_status !== 'merged_with_parent') {
            markBlockedDirty.run('cleanup_blocked_dirty', row.id);
          }
          logPipelineEvent(row.pipeline_id, 'warning', `'${row.name}' cleanup blocked by local files`);
        }
        blockedDirty += 1;
        continue;
      }
      // Git checks locks and local modifications again. No force or global prune.
      run('git', ['worktree', 'remove', '--', path], root);
      if (existsSync(path)) throw new Error('Checkout still present');
      markCleaned.run('cleaned', row.id);
      if (row.archived_at) dockerImagesCleaned += cleanupTaskDockerImagesNow(row.id);
      logPipelineEvent(row.pipeline_id, 'info', `'${row.name}' worktree cleaned after ${row.archived_at ? 'archive' : 'completion'} retention`);
      cleaned += 1;
    } catch {
      // Keep metadata intact on Git errors, including a locked checkout.
      blocked += 1;
      console.warn(`[WorktreeCleanup] could not safely clean task ${row.id}`);
    }
  }

  return {
    blocked,
    blockedDirty,
    cleaned,
    dockerImagesCleaned,
    eligible,
    missingPathCleaned,
    notMerged,
    scanned: candidates.length,
    skipped: tooRecent + notMerged + blocked,
    tooRecent,
  };
}

let cleanupTimer: ReturnType<typeof setInterval> | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let cleanupInFlight = false;

async function runCleanupPass(reason: 'startup' | 'scheduled'): Promise<void> {
  if (cleanupInFlight) {
    console.log(`[WorktreeCleanup:${reason}] skipped because another cleanup run is still in progress`);
    return;
  }

  cleanupInFlight = true;
  const startedAt = Date.now();
  try {
    console.log(`[WorktreeCleanup:${reason}] starting background cleanup scan`);
    const result = await runWorktreeCleanup();
    const durationMs = Date.now() - startedAt;
    console.log(
      `[WorktreeCleanup:${reason}] completed in ${durationMs}ms scanned=${result.scanned} eligible=${result.eligible} cleaned=${result.cleaned} docker_images_cleaned=${result.dockerImagesCleaned} blocked=${result.blocked} blocked_dirty=${result.blockedDirty} cleaned_missing_path=${result.missingPathCleaned} too_recent=${result.tooRecent} not_merged=${result.notMerged} skipped=${result.skipped}`,
    );
  } catch (err) {
    console.error(
      `[WorktreeCleanup:${reason}] failed: ${(err as Error).message}`,
    );
  } finally {
    cleanupInFlight = false;
  }
}

export function startWorktreeCleanupScheduler(): void {
  if (!startupTimer) {
    console.log(
      `[WorktreeCleanup:startup] scheduled in background after ${STARTUP_DELAY_MS}ms`,
    );
    startupTimer = setTimeout(() => {
      startupTimer = null;
      void runCleanupPass('startup');
    }, STARTUP_DELAY_MS);
    startupTimer.unref?.();
  }

  if (!cleanupTimer) {
    cleanupTimer = setInterval(() => {
      void runCleanupPass('scheduled');
    }, CLEANUP_INTERVAL_MS);
    cleanupTimer.unref?.();
  }
}

export function stopWorktreeCleanupScheduler(): void {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }

  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}
