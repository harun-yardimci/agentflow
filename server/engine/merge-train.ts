import { execFileSync } from 'node:child_process';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { eventBus } from './event-bus.js';
import {
  branchHasCommits,
  createTempWorktreeFromRef,
  getGitRoot,
} from './worktree-manager.js';
import { spawnGitConflictFixer } from './task-runner.js';

export interface MergeTrainResult {
  pipelineId: string;
  integrationBranch: string;
  mergedTaskIds: string[];
  skippedTaskIds: string[];
  conflictTaskId: string | null;
  conflictFiles: string[];
  fixerTaskId: string | null;
  headCommit: string | null;
}

const activeMergeTrains = new Set<string>();

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

function refExists(ref: string, cwd: string): boolean {
  try {
    git(['rev-parse', '--verify', ref], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Automatically merge completed task branches for a pipeline (or specific stage)
 * into the pipeline's dedicated integration branch (`pipeline/<slug>`).
 * Uses an isolated temporary worktree so the user's primary checkout is never dirtied.
 */
export function runStageMergeTrain(pipelineId: string, stage?: number): MergeTrainResult {
  if (activeMergeTrains.has(pipelineId)) {
    throw new AppError(409, 'Merge train is already running for this pipeline');
  }
  activeMergeTrains.add(pipelineId);
  try {
    return runStageMergeTrainLocked(pipelineId, stage);
  } finally {
    activeMergeTrains.delete(pipelineId);
  }
}

function assertSafeGitRef(name: string, label: string): string {
  const trimmed = name.trim();
  if (
    !trimmed
    || trimmed.startsWith('-')
    || trimmed.includes('..')
    || trimmed.includes('@{')
    || /[\s~^:?*[\]\\]/.test(trimmed)
    || /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new AppError(400, `Invalid ${label}: "${name}"`);
  }
  return trimmed;
}

function runStageMergeTrainLocked(pipelineId: string, stage?: number): MergeTrainResult {
  const db = getDb();
  const pipeline = db.prepare(
    'SELECT id, name, status, working_dir, git_branch, integration_branch FROM pipelines WHERE id = ?',
  ).get(pipelineId) as {
    id: string;
    name: string;
    status: string;
    working_dir: string;
    git_branch: string | null;
    integration_branch: string | null;
  } | undefined;

  if (!pipeline) throw new AppError(404, 'Pipeline not found');

  const projectDir = pipeline.working_dir;
  const gitRoot = getGitRoot(projectDir);
  const baseBranch = assertSafeGitRef(
    pipeline.git_branch?.trim() || (refExists('main', gitRoot) ? 'main' : 'master'),
    'base branch',
  );
  const integrationBranch = assertSafeGitRef(
    pipeline.integration_branch?.trim() || `pipeline/${pipeline.id}`,
    'integration branch',
  );

  // Ensure integration branch exists (rooted at baseBranch if new)
  if (!refExists(`refs/heads/${integrationBranch}`, gitRoot)) {
    const baseSha = git(['rev-parse', '--verify', `refs/heads/${baseBranch}`], gitRoot);
    git(['update-ref', `refs/heads/${integrationBranch}`, baseSha], gitRoot);
    db.prepare('UPDATE pipelines SET integration_branch = ? WHERE id = ?')
      .run(integrationBranch, pipelineId);
  }

  const sql = stage !== undefined
    ? "SELECT id, name, worktree_status FROM tasks WHERE pipeline_id = ? AND stage = ? AND status = 'completed' AND archived_at IS NULL ORDER BY sort_order ASC"
    : "SELECT id, name, worktree_status FROM tasks WHERE pipeline_id = ? AND status = 'completed' AND archived_at IS NULL ORDER BY stage ASC, sort_order ASC";

  const candidateTasks = (stage !== undefined
    ? db.prepare(sql).all(pipelineId, stage)
    : db.prepare(sql).all(pipelineId)) as Array<{ id: string; name: string; worktree_status: string | null }>;

  const mergeable: Array<{ id: string; name: string; branch: string }> = [];
  const skippedTaskIds: string[] = [];

  for (const t of candidateTasks) {
    if (t.worktree_status === 'merged' || t.worktree_status === 'merged_with_parent') {
      skippedTaskIds.push(t.id);
      continue;
    }
    const branch = `task/${t.id}`;
    if (!refExists(`refs/heads/${branch}`, gitRoot) || !branchHasCommits(branch, projectDir, integrationBranch)) {
      skippedTaskIds.push(t.id);
      continue;
    }
    mergeable.push({ id: t.id, name: t.name, branch });
  }

  if (mergeable.length === 0) {
    const currentHead = refExists(`refs/heads/${integrationBranch}`, gitRoot)
      ? git(['rev-parse', '--short', `refs/heads/${integrationBranch}`], gitRoot)
      : null;
    return {
      pipelineId,
      integrationBranch,
      mergedTaskIds: [],
      skippedTaskIds,
      conflictTaskId: null,
      conflictFiles: [],
      fixerTaskId: null,
      headCommit: currentHead,
    };
  }

  const insertLog = db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');
  const baseCommit = git(['rev-parse', '--verify', `refs/heads/${integrationBranch}`], gitRoot);
  const tempWt = createTempWorktreeFromRef(projectDir, baseCommit, `train-${pipelineId}`);

  const mergedTaskIds: string[] = [];
  let conflictTaskId: string | null = null;
  let conflictFiles: string[] = [];
  let fixerTaskId: string | null = null;

  try {
    for (const item of mergeable) {
      try {
        git(['merge', item.branch, '--no-edit', '-m', `merge(train): ${item.name} (${item.branch})`], tempWt.path);
        mergedTaskIds.push(item.id);
        db.prepare("UPDATE tasks SET worktree_status = 'merged' WHERE id = ?").run(item.id);
      } catch (err) {
        try {
          const cf = git(['diff', '--name-only', '--diff-filter=U'], tempWt.path);
          conflictFiles = cf ? cf.split('\n').filter(Boolean) : [];
        } catch {
          conflictFiles = [];
        }
        const curBaseSha = git(['rev-parse', 'HEAD'], tempWt.path);
        const branchSha = refExists(`refs/heads/${item.branch}`, gitRoot)
          ? git(['rev-parse', `refs/heads/${item.branch}`], gitRoot)
          : null;
        try {
          git(['merge', '--abort'], tempWt.path);
        } catch { /* ignore */ }

        // Save any merges already completed before conflict (CAS against baseCommit)
        if (mergedTaskIds.length > 0) {
          git(['update-ref', `refs/heads/${integrationBranch}`, curBaseSha, baseCommit], gitRoot);
        }

        conflictTaskId = item.id;
        db.prepare("UPDATE tasks SET worktree_status = 'blocked_by_conflict' WHERE id = ?").run(item.id);

        fixerTaskId = spawnGitConflictFixer(
          item.id,
          pipelineId,
          conflictFiles,
          'merge',
          item.branch,
          integrationBranch,
          tempWt.path,
          curBaseSha,
          branchSha,
          (err as Error).message?.slice(0, 2000),
        );

        insertLog.run(
          pipelineId,
          logTimestamp(),
          'warning',
          `Merge train hit conflict merging '${item.name}' into ${integrationBranch} (${conflictFiles.join(', ') || 'unknown'})`,
        );

        eventBus.emit('merge_train:updated', {
          pipelineId,
          pipelineName: pipeline.name,
          status: pipeline.status,
          stage: stage ?? -1,
          branch: integrationBranch,
          mergedCount: mergedTaskIds.length,
          totalCount: mergeable.length,
          state: 'conflict',
        });

        // Do NOT clean up tempWt — conflict fixer needs it!
        return {
          pipelineId,
          integrationBranch,
          mergedTaskIds,
          skippedTaskIds,
          conflictTaskId,
          conflictFiles,
          fixerTaskId,
          headCommit: curBaseSha.slice(0, 8),
        };
      }
    }

    const finalSha = git(['rev-parse', 'HEAD'], tempWt.path);
    git(['update-ref', `refs/heads/${integrationBranch}`, finalSha, baseCommit], gitRoot);
    tempWt.cleanup();

    insertLog.run(
      pipelineId,
      logTimestamp(),
      'success',
      `Merge train merged ${mergedTaskIds.length} branch(es) into ${integrationBranch} (${finalSha.slice(0, 8)})`,
    );

    eventBus.emit('merge_train:updated', {
      pipelineId,
      pipelineName: pipeline.name,
      status: pipeline.status,
      stage: stage ?? -1,
      branch: integrationBranch,
      mergedCount: mergedTaskIds.length,
      totalCount: mergeable.length,
      state: 'merged',
    });

    return {
      pipelineId,
      integrationBranch,
      mergedTaskIds,
      skippedTaskIds,
      conflictTaskId: null,
      conflictFiles: [],
      fixerTaskId: null,
      headCommit: finalSha.slice(0, 8),
    };
  } catch (err) {
    tempWt.cleanup();
    throw err;
  }
}

/** The branch that delivery PRs merge into. */
export function resolveBaseBranch(pipelineId: string): string {
  const pipeline = getDb().prepare('SELECT working_dir, git_branch FROM pipelines WHERE id = ?')
    .get(pipelineId) as { working_dir: string; git_branch: string | null } | undefined;
  if (!pipeline) throw new AppError(404, 'Pipeline not found');
  return assertSafeGitRef(
    pipeline.git_branch?.trim() || (refExists('main', getGitRoot(pipeline.working_dir)) ? 'main' : 'master'),
    'base branch',
  );
}

/** Find the integration branch a delivery PR is opened from. */
export function resolveDeliveryBranch(pipelineId: string) {
  const db = getDb();
  const pipeline = db.prepare(
    'SELECT id, name, status, autonomy_mode, description, working_dir, git_branch, integration_branch FROM pipelines WHERE id = ?',
  ).get(pipelineId) as {
    id: string;
    name: string;
    status: string;
    autonomy_mode: string;
    description: string;
    working_dir: string;
    git_branch: string | null;
    integration_branch: string | null;
  } | undefined;
  if (!pipeline) throw new AppError(404, 'Pipeline not found');

  const gitRoot = getGitRoot(pipeline.working_dir);
  const branch = assertSafeGitRef(
    pipeline.integration_branch?.trim() || `pipeline/${pipeline.id}`,
    'integration branch',
  );
  const baseBranch = resolveBaseBranch(pipelineId);

  if (!refExists(`refs/heads/${branch}`, gitRoot)) {
    throw new AppError(400, `Integration branch '${branch}' does not exist yet. Run the merge train first.`);
  }

  return { pipeline, gitRoot, branch, baseBranch };
}

/**
 * Push the pipeline's integration branch and open a GitHub Pull Request via `gh` CLI.
 * If the branch already has an open PR, the push updates it and that PR is returned.
 */
export function createDeliveryPullRequest(
  pipelineId: string,
  options?: { title?: string; body?: string; draft?: boolean },
): { ok: true; prUrl: string; branch: string; created: boolean } {
  const db = getDb();
  const { pipeline, gitRoot, branch, baseBranch } = resolveDeliveryBranch(pipelineId);

  try {
    execFileSync('git', ['push', '-u', 'origin', '--', `refs/heads/${branch}`], { cwd: gitRoot, stdio: 'pipe' });
  } catch (err) {
    throw new AppError(400, `Failed to push ${branch} to origin: ${(err as Error).message}`);
  }

  try {
    const existing = execFileSync(
      'gh',
      ['pr', 'list', '--head', branch, '--base', baseBranch, '--state', 'open',
        // --head matches the branch name only, so a fork's PR can show up here too.
        '--json', 'url,isCrossRepository', '--jq', 'map(select(.isCrossRepository | not))[0].url // ""'],
      { cwd: gitRoot, stdio: 'pipe' },
    ).toString().trim();
    if (existing) return { ok: true, prUrl: existing, branch, created: false };
  } catch { /* `gh pr create` below reports what is wrong */ }

  const title = options?.title?.trim() || `feat(factory): ${pipeline.name}`;
  const body = options?.body?.trim() || `Automated delivery from AgentFlow 2.0.\n\n${pipeline.description || ''}`;
  const args = ['pr', 'create', '--base', baseBranch, '--head', branch, '--title', title, '--body', body];
  if (options?.draft) args.push('--draft');

  try {
    const out = execFileSync('gh', args, { cwd: gitRoot, stdio: 'pipe' }).toString().trim();
    db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
      .run(pipelineId, logTimestamp(), 'success', `Delivery PR created: ${out}`);
    return { ok: true, prUrl: out, branch, created: true };
  } catch (err) {
    throw new AppError(400, `GitHub PR creation failed (ensure 'gh' CLI is installed and authenticated): ${(err as Error).message}`);
  }
}
