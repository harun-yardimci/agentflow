import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { eventBus } from '../engine/event-bus.js';
import { workerPool } from '../engine/worker-pool.js';
import { runTask } from '../engine/task-runner.js';
import { enforcePipelineBudget } from '../engine/budget-guard.js';
import { upsertBlackboardEntry } from '../engine/director-service.js';
import { runStageMergeTrain } from '../engine/merge-train.js';
import { recalcPipelineStatus } from './pipeline-service.js';

const execFileAsync = promisify(execFile);
const MAX_PR_FIXERS_PER_PR = 5;

export interface PrFeedbackResult {
  handled: boolean;
  pipelineId: string | null;
  fixerTaskId: string | null;
  kind: 'review' | 'comment' | 'ci_failure' | 'ignored';
  summary: string;
}

export interface PrFeedbackSyncResult {
  pipelineId: string;
  prNumber: number | null;
  prUrl: string | null;
  failingChecks: string[];
  reviewCommentsCount: number;
  fixerTaskId: string | null;
  summary: string;
}

interface PipelineMatchRow {
  id: string;
  name: string;
  status: string;
  working_dir: string;
  autonomy_mode: string;
  integration_branch: string | null;
}

/** Resolve an AgentFlow pipeline from a PR head branch (`pipeline/<id>`, exact integration_branch, or `task/<taskId>`) */
export function findPipelineForBranch(branchName: string | null | undefined): PipelineMatchRow | null {
  const clean = branchName?.trim();
  if (!clean) return null;
  const db = getDb();

  // 1. Direct integration_branch match
  const byIntegration = db
    .prepare('SELECT id, name, status, working_dir, autonomy_mode, integration_branch FROM pipelines WHERE integration_branch = ? LIMIT 1')
    .get(clean) as PipelineMatchRow | undefined;
  if (byIntegration) return byIntegration;

  // 2. Convention `pipeline/<pipelineId>`
  if (clean.startsWith('pipeline/')) {
    const candidateId = clean.slice('pipeline/'.length);
    const byId = db
      .prepare('SELECT id, name, status, working_dir, autonomy_mode, integration_branch FROM pipelines WHERE id = ? LIMIT 1')
      .get(candidateId) as PipelineMatchRow | undefined;
    if (byId) return byId;
  }

  // 3. Convention `task/<taskId>`
  if (clean.startsWith('task/')) {
    const taskId = clean.slice('task/'.length);
    const taskRow = db
      .prepare('SELECT pipeline_id FROM tasks WHERE id = ? LIMIT 1')
      .get(taskId) as { pipeline_id: string } | undefined;
    if (taskRow) {
      const byTask = db
        .prepare('SELECT id, name, status, working_dir, autonomy_mode, integration_branch FROM pipelines WHERE id = ? LIMIT 1')
        .get(taskRow.pipeline_id) as PipelineMatchRow | undefined;
      if (byTask) return byTask;
    }
  }

  return null;
}

function readAutoStartSetting(): boolean {
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT value FROM settings WHERE key = 'webhook_auto_start'")
      .get() as { value: string } | undefined;
    return row?.value !== 'false';
  } catch {
    return true;
  }
}

/**
 * Anyone can review a PR in a public repository, and the text of a review becomes an agent's
 * instructions. Only people with access to the repository may give those.
 */
export function isTrustedReviewer(association: unknown): boolean {
  return association === 'OWNER' || association === 'MEMBER' || association === 'COLLABORATOR';
}

export function spawnPrFeedbackFixerTask(input: {
  pipeline: Pick<PipelineMatchRow, 'id' | 'name' | 'status' | 'autonomy_mode'>;
  prNumber: number;
  kind: 'review' | 'comment' | 'ci_failure';
  title: string;
  details: string;
  targetFilePath?: string | null;
  branchName: string;
  autoStart: boolean;
}): { taskId: string | null; reason?: string; deduplicated?: boolean } {
  const db = getDb();

  // Budget guard: never spawn webhook-driven fixer tasks once a factory's cost cap is exceeded
  try {
    const budget = enforcePipelineBudget(input.pipeline.id);
    if (!budget.allowed) {
      db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
        .run(input.pipeline.id, logTimestamp(), 'warning', `[PRLoop] Skipped PR #${input.prNumber} fixer — pipeline budget cap exceeded`);
      return { taskId: null, reason: 'Pipeline budget cap exceeded' };
    }
  } catch { /* non-fatal in minimal test DBs */ }

  const prefix = input.kind === 'ci_failure' ? 'CI Failure Fix' : 'PR Review Fix';
  const taskName = `${prefix} (#${input.prNumber}): ${input.title.slice(0, 64)}`;

  // Deduplicate: if an identical active fixer for the same PR & trigger is already queued/running, reuse it
  const activeExisting = db
    .prepare(`
      SELECT id FROM tasks
      WHERE pipeline_id = ? AND name = ? AND archived_at IS NULL
        AND status IN ('queued', 'running', 'awaiting_approval')
      ORDER BY created_at DESC LIMIT 1
    `)
    .get(input.pipeline.id, taskName) as { id: string } | undefined;
  if (activeExisting) {
    return { taskId: activeExisting.id, deduplicated: true, reason: `Reused active ${prefix} task ${activeExisting.id}` };
  }

  // Loop breaker: cap total PR feedback fixer tasks per PR to prevent infinite push -> CI fail -> fix storms
  const prAllLike = `%Fix (#${input.prNumber}):%`;
  const totalForPr = (
    db.prepare('SELECT COUNT(*) AS cnt FROM tasks WHERE pipeline_id = ? AND name LIKE ? AND archived_at IS NULL')
      .get(input.pipeline.id, prAllLike) as { cnt: number }
  ).cnt;
  if (totalForPr >= MAX_PR_FIXERS_PER_PR) {
    db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
      .run(
        input.pipeline.id,
        logTimestamp(),
        'warning',
        `[PRLoop] Halted automated PR #${input.prNumber} fixer loop — reached max ${MAX_PR_FIXERS_PER_PR} fixer attempts`,
      );
    return { taskId: null, reason: `Reached max ${MAX_PR_FIXERS_PER_PR} automated fixer attempts for PR #${input.prNumber}` };
  }

  const agentRow = (
    db.prepare("SELECT id, name, default_model FROM agents WHERE id = 'developer'").get()
    ?? db.prepare('SELECT id, name, default_model FROM agents LIMIT 1').get()
  ) as { id: string; name: string; default_model: string } | undefined;

  const agentId = agentRow?.id ?? 'developer';
  const model = agentRow?.default_model ?? 'claude:sonnet';

  const stages = db
    .prepare('SELECT id, sort_order FROM pipeline_stages WHERE pipeline_id = ? ORDER BY sort_order ASC')
    .all(input.pipeline.id) as Array<{ id: string; sort_order: number }>;
  const targetStage = Math.max(0, stages.length - 1);
  const stageId = stages[targetStage]?.id ?? null;

  const maxSortRow = db
    .prepare('SELECT COALESCE(MAX(sort_order), -1) AS mx FROM tasks WHERE pipeline_id = ?')
    .get(input.pipeline.id) as { mx: number };

  const taskId = `t_prfix_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const ownedPaths = input.targetFilePath ? [input.targetFilePath] : [];
  const approval = input.pipeline.autonomy_mode === 'supervised' ? 'manual' : 'auto';
  const initialStatus = approval === 'auto' ? 'queued' : 'awaiting_approval';

  const prompt = [
    `## Automated ${prefix} for Pull Request #${input.prNumber}`,
    `Branch: \`${input.branchName}\``,
    input.targetFilePath ? `Referenced file: \`${input.targetFilePath}\`` : '',
    '',
    '### Feedback / Failure Details',
    input.details.slice(0, 8000),
    '',
    '### Resolution Instructions',
    '1. Address every review comment or CI failure reported above with minimal, clean changes.',
    '2. Run the project lint/test/build checks locally to confirm all checks pass.',
    '3. Commit cleanly on the PR branch (`git add -A && git commit -m "fix(pr): address review/CI feedback"`).',
    `4. Record your resolution note using [BLACKBOARD key="pr_${input.prNumber}_fix" category="pr_feedback"]...[/BLACKBOARD].`,
  ].filter(Boolean).join('\n');

  db.prepare(`
    INSERT INTO tasks (
      id, pipeline_id, name, agent_id, model, approval, status,
      stage, stage_id, input, original_input, current_input,
      sort_order, timeout_ms, task_type, priority, use_worktree,
      branch, owned_paths_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1800000, 'spawned', 'urgent', 1, ?, ?, ?)
  `).run(
    taskId,
    input.pipeline.id,
    taskName,
    agentId,
    model,
    approval,
    initialStatus,
    targetStage,
    stageId,
    prompt,
    prompt,
    prompt,
    (maxSortRow.mx ?? -1) + 1,
    input.branchName,
    JSON.stringify(ownedPaths),
    logTimestamp(),
  );

  upsertBlackboardEntry({
    pipelineId: input.pipeline.id,
    taskId,
    agentId,
    category: 'pr_feedback',
    key: `pr_${input.prNumber}_${input.kind}_${Date.now().toString(36)}`,
    value: `${taskName} — ${input.details.slice(0, 360)}`,
  });

  db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
    .run(input.pipeline.id, logTimestamp(), 'warning', `[PRLoop] Spawned '${taskName}' on branch ${input.branchName}`);

  recalcPipelineStatus(input.pipeline.id);

  eventBus.emit('pr:feedback_received', {
    pipelineId: input.pipeline.id,
    pipelineName: input.pipeline.name,
    status: input.pipeline.status,
    prNumber: input.prNumber,
    kind: input.kind,
    fixerTaskId: taskId,
    summary: taskName,
  });

  if (input.autoStart && initialStatus === 'queued') {
    workerPool.enqueue({
      taskId,
      pipelineId: input.pipeline.id,
      taskName,
      execute: () => runTask(taskId),
    });
    db.prepare("UPDATE pipelines SET status = 'running' WHERE id = ?").run(input.pipeline.id);
  }

  return { taskId };
}

/**
 * Process GitHub PR review, inline review comment, or CI check/workflow failure webhooks
 * and spawn a focused fixer task on the owning AgentFlow factory branch.
 */
export function handleGitHubPrFeedbackEvent(input: {
  eventType: string;
  payload: Record<string, unknown>;
  autoStartOverride?: boolean;
}): PrFeedbackResult {
  const autoStart = input.autoStartOverride ?? readAutoStartSetting();

  if (input.eventType === 'pull_request_review') {
    const action = typeof input.payload.action === 'string' ? input.payload.action : '';
    const review = input.payload.review as Record<string, unknown> | undefined;
    const pr = input.payload.pull_request as Record<string, unknown> | undefined;
    const head = pr?.head as Record<string, unknown> | undefined;
    const branch = typeof head?.ref === 'string' ? head.ref : '';
    const state = typeof review?.state === 'string' ? review.state.toLowerCase() : '';
    const body = typeof review?.body === 'string' ? review.body.trim() : '';
    const prNumber = typeof pr?.number === 'number' ? pr.number : 0;

    if (!isTrustedReviewer(review?.author_association)) {
      return { handled: false, pipelineId: null, fixerTaskId: null, kind: 'ignored', summary: 'Ignored a PR review from someone without access to the repository' };
    }

    if (action !== 'submitted' || (state !== 'changes_requested' && !(state === 'commented' && body.length > 0))) {
      return { handled: false, pipelineId: null, fixerTaskId: null, kind: 'ignored', summary: `Ignored PR review (${action}/${state})` };
    }

    const pipeline = findPipelineForBranch(branch);
    if (!pipeline) {
      return { handled: false, pipelineId: null, fixerTaskId: null, kind: 'ignored', summary: `No factory matched PR branch "${branch}"` };
    }

    const reviewer = (review?.user as { login?: string } | undefined)?.login ?? 'reviewer';
    const spawned = spawnPrFeedbackFixerTask({
      pipeline,
      prNumber,
      kind: 'review',
      title: `Changes requested by @${reviewer}`,
      details: body || `Reviewer @${reviewer} requested changes on PR #${prNumber}.`,
      branchName: branch,
      autoStart,
    });

    return {
      handled: Boolean(spawned.taskId),
      pipelineId: pipeline.id,
      fixerTaskId: spawned.taskId,
      kind: spawned.taskId ? 'review' : 'ignored',
      summary: spawned.reason ?? `Spawned PR review fixer for #${prNumber} on ${pipeline.name}`,
    };
  }

  if (input.eventType === 'pull_request_review_comment') {
    const action = typeof input.payload.action === 'string' ? input.payload.action : '';
    const comment = input.payload.comment as Record<string, unknown> | undefined;
    const pr = input.payload.pull_request as Record<string, unknown> | undefined;
    const head = pr?.head as Record<string, unknown> | undefined;
    const branch = typeof head?.ref === 'string' ? head.ref : '';
    const body = typeof comment?.body === 'string' ? comment.body.trim() : '';
    const filePath = typeof comment?.path === 'string' ? comment.path.trim() : null;
    const line = typeof comment?.line === 'number' ? comment.line : null;
    const prNumber = typeof pr?.number === 'number' ? pr.number : 0;

    if (!isTrustedReviewer(comment?.author_association)) {
      return { handled: false, pipelineId: null, fixerTaskId: null, kind: 'ignored', summary: 'Ignored a PR comment from someone without access to the repository' };
    }

    if (action !== 'created' || !body) {
      return { handled: false, pipelineId: null, fixerTaskId: null, kind: 'ignored', summary: `Ignored PR review comment (${action})` };
    }

    const pipeline = findPipelineForBranch(branch);
    if (!pipeline) {
      return { handled: false, pipelineId: null, fixerTaskId: null, kind: 'ignored', summary: `No factory matched PR branch "${branch}"` };
    }

    const reviewer = (comment?.user as { login?: string } | undefined)?.login ?? 'reviewer';
    const locationLabel = filePath ? `${filePath}${line ? `:${line}` : ''}` : `PR #${prNumber}`;
    const diffHunk = typeof comment?.diff_hunk === 'string' ? `\n\nDiff context:\n\`\`\`diff\n${comment.diff_hunk.slice(-800)}\n\`\`\`` : '';

    const spawned = spawnPrFeedbackFixerTask({
      pipeline,
      prNumber,
      kind: 'comment',
      title: `${locationLabel}`,
      details: `@${reviewer} commented on \`${locationLabel}\`:\n${body}${diffHunk}`,
      targetFilePath: filePath,
      branchName: branch,
      autoStart,
    });

    return {
      handled: Boolean(spawned.taskId),
      pipelineId: pipeline.id,
      fixerTaskId: spawned.taskId,
      kind: spawned.taskId ? 'comment' : 'ignored',
      summary: spawned.reason ?? `Spawned inline comment fixer for ${locationLabel} on ${pipeline.name}`,
    };
  }

  if (input.eventType === 'check_run' || input.eventType === 'workflow_run') {
    const action = typeof input.payload.action === 'string' ? input.payload.action : '';
    const runObj = (input.eventType === 'check_run' ? input.payload.check_run : input.payload.workflow_run) as Record<string, unknown> | undefined;
    const conclusion = typeof runObj?.conclusion === 'string' ? runObj.conclusion.toLowerCase() : '';

    if (action !== 'completed' || !['failure', 'timed_out', 'action_required'].includes(conclusion)) {
      return { handled: false, pipelineId: null, fixerTaskId: null, kind: 'ignored', summary: `Ignored ${input.eventType} (${action}/${conclusion})` };
    }

    const checkSuite = runObj?.check_suite as Record<string, unknown> | undefined;
    const branch =
      (typeof runObj?.head_branch === 'string' ? runObj.head_branch : '')
      || (typeof checkSuite?.head_branch === 'string' ? checkSuite.head_branch : '');

    const prs = Array.isArray(runObj?.pull_requests) ? runObj.pull_requests : [];
    const prNumber = typeof (prs[0] as { number?: unknown } | undefined)?.number === 'number'
      ? ((prs[0] as { number: number }).number)
      : 0;

    const pipeline = findPipelineForBranch(branch);
    if (!pipeline) {
      return { handled: false, pipelineId: null, fixerTaskId: null, kind: 'ignored', summary: `No factory matched CI branch "${branch}"` };
    }
    // The delivery watcher starts one fix for all failed checks.
    if (getDb().prepare("SELECT 1 FROM delivery_watches WHERE pipeline_id = ? AND follow_up != 'none' AND state NOT IN ('merged', 'closed')").get(pipeline.id)) {
      return { handled: false, pipelineId: pipeline.id, fixerTaskId: null, kind: 'ignored', summary: 'AgentFlow already watches the CI of this PR' };
    }

    const checkName = typeof runObj?.name === 'string' ? runObj.name : input.eventType;
    const htmlUrl = typeof runObj?.html_url === 'string' ? runObj.html_url : '';
    const outputObj = runObj?.output as { title?: string; summary?: string; text?: string } | undefined;
    const details = [
      `CI check "${checkName}" finished with conclusion: ${conclusion}`,
      htmlUrl ? `Run URL: ${htmlUrl}` : '',
      outputObj?.title ? `Title: ${outputObj.title}` : '',
      outputObj?.summary ? `Summary: ${outputObj.summary}` : '',
      outputObj?.text ? `Details:\n${outputObj.text.slice(0, 2000)}` : '',
    ].filter(Boolean).join('\n');

    const spawned = spawnPrFeedbackFixerTask({
      pipeline,
      prNumber,
      kind: 'ci_failure',
      title: checkName,
      details,
      branchName: branch,
      autoStart,
    });

    return {
      handled: Boolean(spawned.taskId),
      pipelineId: pipeline.id,
      fixerTaskId: spawned.taskId,
      kind: spawned.taskId ? 'ci_failure' : 'ignored',
      summary: spawned.reason ?? `Spawned CI failure fixer for "${checkName}" on ${pipeline.name}`,
    };
  }

  return { handled: false, pipelineId: null, fixerTaskId: null, kind: 'ignored', summary: `Unsupported PR feedback event: ${input.eventType}` };
}

/**
 * Local operator fallback (no public webhook required):
 * Uses async `gh pr view` for the factory's integration branch to pull failing CI checks and
 * change-request reviews, then spawns a single consolidated fixer task if issues exist.
 */
export async function syncPrFeedbackViaGh(
  pipelineId: string,
  options?: { autoStart?: boolean },
): Promise<PrFeedbackSyncResult> {
  const db = getDb();
  const pipeline = db
    .prepare('SELECT id, name, status, working_dir, autonomy_mode, integration_branch FROM pipelines WHERE id = ?')
    .get(pipelineId) as PipelineMatchRow | undefined;

  if (!pipeline) throw new AppError(404, 'Pipeline not found');
  if (!pipeline.working_dir || !existsSync(pipeline.working_dir)) {
    throw new AppError(400, 'Factory working directory does not exist');
  }

  const branch = pipeline.integration_branch?.trim() || `pipeline/${pipeline.id}`;
  if (!isSafeBranchName(branch)) {
    throw new AppError(400, `Unsafe integration branch name: "${branch}"`);
  }

  let rawJson: string;
  try {
    const { stdout } = await execFileAsync(
      'gh',
      ['pr', 'view', branch, '--json', 'number,url,reviews,comments,statusCheckRollup'],
      { cwd: pipeline.working_dir, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
    );
    rawJson = stdout.toString().trim();
  } catch (err) {
    throw new AppError(
      400,
      `Could not fetch PR status for branch "${branch}" via gh CLI: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`,
    );
  }

  let parsed: {
    number?: number;
    url?: string;
    reviews?: Array<{ authorAssociation?: string; state?: string; body?: string; author?: { login?: string } }>;
    comments?: Array<{ body?: string; author?: { login?: string } }>;
    statusCheckRollup?: Array<{ name?: string; conclusion?: string; state?: string; detailsUrl?: string }>;
  };
  try {
    parsed = JSON.parse(rawJson) as typeof parsed;
  } catch {
    throw new AppError(502, `Malformed JSON returned by gh CLI for branch "${branch}"`);
  }

  const prNumber = parsed.number ?? 0;
  const prUrl = parsed.url ?? null;

  const failingChecks = (parsed.statusCheckRollup ?? [])
    .filter((c) => {
      const state = (c.conclusion || c.state || '').toUpperCase();
      return ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(state);
    })
    .map((c) => `${c.name ?? 'CI Check'} (${c.conclusion || c.state})${c.detailsUrl ? ` — ${c.detailsUrl}` : ''}`);

  const actionableReviews = (parsed.reviews ?? [])
    .filter((r) => isTrustedReviewer(r.authorAssociation) && (r.state ?? '').toUpperCase() === 'CHANGES_REQUESTED' && (r.body ?? '').trim().length > 0)
    .map((r) => `@${r.author?.login ?? 'reviewer'}: ${(r.body ?? '').trim()}`);

  if (failingChecks.length === 0 && actionableReviews.length === 0) {
    return {
      pipelineId: pipeline.id,
      prNumber,
      prUrl,
      failingChecks: [],
      reviewCommentsCount: 0,
      fixerTaskId: null,
      summary: `PR #${prNumber} is green — no failing CI checks or requested changes found.`,
    };
  }

  const combinedDetails = [
    failingChecks.length > 0 ? `### Failing CI Checks\n${failingChecks.map((c) => `- ${c}`).join('\n')}` : '',
    actionableReviews.length > 0 ? `### Requested PR Review Changes\n${actionableReviews.map((r) => `- ${r}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');

  const spawned = spawnPrFeedbackFixerTask({
    pipeline,
    prNumber,
    kind: failingChecks.length > 0 ? 'ci_failure' : 'review',
    title: failingChecks.length > 0 ? `${failingChecks.length} failing CI check(s)` : `${actionableReviews.length} review change request(s)`,
    details: combinedDetails,
    branchName: branch,
    autoStart: options?.autoStart ?? readAutoStartSetting(),
  });

  return {
    pipelineId: pipeline.id,
    prNumber,
    prUrl,
    failingChecks,
    reviewCommentsCount: actionableReviews.length,
    fixerTaskId: spawned.taskId,
    summary: spawned.reason
      ?? `Synced PR #${prNumber} and spawned fixer task ${spawned.taskId} (${failingChecks.length} failing CI, ${actionableReviews.length} review changes).`,
  };
}

export interface PrFixerFinalizeResult {
  handled: boolean;
  merged: boolean;
  pushed: boolean;
  integrationBranch: string | null;
  summary: string;
}

function isSafeBranchName(name: string): boolean {
  const trimmed = name.trim();
  return Boolean(
    trimmed
    && !trimmed.startsWith('-')
    && !trimmed.includes('..')
    && !trimmed.includes('@{')
    // eslint-disable-next-line no-control-regex
    && !/[\x00-\x1f\x7f\s~^:?*[\]\\]/.test(trimmed),
  );
}

/**
 * Closed-loop PR Fix Finalizer:
 * When a `PR Review Fix (#...)` or `CI Failure Fix (#...)` task completes cleanly,
 * merges the fix branch back into the PR's integration branch via Auto-Merge Train
 * (or pushes the task branch directly for `task/` PRs), and if `pr_auto_push` is enabled
 * and an `origin` remote exists, pushes the update back to GitHub so CI re-runs automatically.
 */
export function finalizePrFeedbackFixerTask(
  taskId: string,
  options?: { allowPush?: boolean },
): PrFixerFinalizeResult {
  const db = getDb();
  const task = db
    .prepare('SELECT id, pipeline_id, name, stage, branch FROM tasks WHERE id = ?')
    .get(taskId) as { id: string; pipeline_id: string; name: string; stage: number; branch: string | null } | undefined;

  if (
    !task
    || (!task.name.startsWith('PR Review Fix (#') && !task.name.startsWith('CI Failure Fix (#'))
  ) {
    return { handled: false, merged: false, pushed: false, integrationBranch: null, summary: 'Not a PR feedback fixer task' };
  }

  const pipeline = db
    .prepare('SELECT id, name, working_dir, autonomy_mode, integration_branch FROM pipelines WHERE id = ?')
    .get(task.pipeline_id) as {
      id: string;
      name: string;
      working_dir: string;
      autonomy_mode: string;
      integration_branch: string | null;
    } | undefined;

  if (!pipeline || !pipeline.working_dir || !existsSync(pipeline.working_dir)) {
    return { handled: true, merged: false, pushed: false, integrationBranch: null, summary: 'Pipeline workspace unavailable' };
  }

  const isTaskBranchPr = Boolean(task.branch?.trim().startsWith('task/'));
  let targetBranch = isTaskBranchPr
    ? task.branch!.trim()
    : (pipeline.integration_branch?.trim() || task.branch?.trim() || `pipeline/${pipeline.id}`);
  let merged = false;

  if (isTaskBranchPr) {
    // For single-task PRs (`task/<id>`), verify the branch exists locally and promote it directly
    try {
      if (isSafeBranchName(targetBranch)) {
        execFileSync('git', ['rev-parse', '--verify', `refs/heads/${targetBranch}`], {
          cwd: pipeline.working_dir,
          stdio: 'pipe',
        });
        merged = true;
      }
    } catch { /* branch missing */ }
  } else {
    try {
      const train = runStageMergeTrain(pipeline.id, task.stage);
      targetBranch = train.integrationBranch;
      merged = train.mergedTaskIds.includes(task.id);
    } catch {
      // Non-git workspace or already merged
    }
  }

  // Push back to origin when pr_auto_push !== 'false' (opt-out) and origin remote is configured
  const pushSetting = db
    .prepare("SELECT value FROM settings WHERE key = 'pr_auto_push'")
    .get() as { value: string } | undefined;
  const shouldPush = options?.allowPush !== false && pushSetting?.value !== 'false' && merged && isSafeBranchName(targetBranch);

  let pushed = false;
  if (shouldPush) {
    try {
      const hasOrigin = execFileSync('git', ['remote'], { cwd: pipeline.working_dir, stdio: 'pipe' })
        .toString()
        .split('\n')
        .map((r) => r.trim())
        .includes('origin');

      if (hasOrigin) {
        execFileSync(
          'git',
          ['push', '-u', 'origin', '--', `refs/heads/${targetBranch}`],
          { cwd: pipeline.working_dir, stdio: 'pipe', timeout: 30_000 },
        );
        pushed = true;
      }
    } catch (err) {
      db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
        .run(
          pipeline.id,
          logTimestamp(),
          'warning',
          `[PRLoop] Merged '${task.name}' into ${targetBranch} locally, but auto-push skipped: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`,
        );
    }
  }

  const summary = pushed
    ? `Merged & pushed PR fix '${task.name}' to origin/${targetBranch}`
    : merged
      ? `Merged PR fix '${task.name}' into local branch ${targetBranch}`
      : `PR fix '${task.name}' completed (no new branch commits to merge)`;

  if (merged || pushed) {
    db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
      .run(pipeline.id, logTimestamp(), 'success', `[PRLoop] ${summary}`);
    upsertBlackboardEntry({
      pipelineId: pipeline.id,
      taskId: task.id,
      category: 'pr_feedback',
      key: `pr_push_${task.id.slice(-6)}`,
      value: summary,
    });
  }

  return { handled: true, merged, pushed, integrationBranch: targetBranch, summary };
}
