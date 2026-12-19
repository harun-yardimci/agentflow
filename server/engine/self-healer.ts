import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { getDb } from '../db/connection.js';
import type { GateRunRecord } from './verification-runner.js';

export interface FailureFingerprint {
  signature: string;
  failedGates: string[];
  diffHash: string;
}

export interface HealDecision {
  shouldHeal: boolean;
  reason: string;
  thrashDetected: boolean;
  nextHealCount: number;
  escalatedModel: string | null;
  feedbackPrompt: string;
  signature: string;
}

/** Normalize stderr/stdout text by stripping volatile timestamps, line durations, and hex hashes. */
function normalizeDiagnostic(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<ts>')
    .replace(/\b\d+(\.\d+)?\s*(ms|s|sec)\b/gi, '<dur>')
    .replace(/\b[0-9a-f]{7,40}\b/gi, '<hex>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
}

function getWorktreeDiffHash(workingDir: string): string {
  try {
    const diff = execFileSync('git', ['diff', 'HEAD'], {
      cwd: workingDir,
      stdio: 'pipe',
      maxBuffer: 2 * 1024 * 1024,
    }).toString();
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: workingDir,
      stdio: 'pipe',
    }).toString().trim();
    return createHash('sha256').update(`${head}:${diff}`).digest('hex').slice(0, 16);
  } catch {
    return 'no-git';
  }
}

export function computeFailureFingerprint(
  failedRuns: GateRunRecord[],
  workingDir: string,
): FailureFingerprint {
  const failedGates = failedRuns.map((r) => r.gateName ?? r.gateId).sort();
  const normalizedErrors = failedRuns
    .map((r) => `${r.gateName ?? r.gateId}:${normalizeDiagnostic(r.stderr || r.stdout)}`)
    .sort()
    .join('\n');
  const diffHash = getWorktreeDiffHash(workingDir);
  const signature = createHash('sha256')
    .update(`${normalizedErrors}::${diffHash}`)
    .digest('hex')
    .slice(0, 24);

  return { signature, failedGates, diffHash };
}

/** Build a structured self-healing follow-up prompt containing exact failing gates & stderr. */
export function buildSelfHealPrompt(
  failedRuns: GateRunRecord[],
  nextHealCount: number,
  maxHealLoops: number,
  escalatedFromModel: string | null,
): string {
  const sections = failedRuns.map((run) => {
    const output = (run.stderr || run.stdout || 'No output captured').trim();
    const clipped = output.length > 3500 ? `... (truncated)\n${output.slice(-3500)}` : output;
    return [
      `### Failed Gate: ${run.gateName ?? run.gateId} (${run.status}, exit ${run.exitCode ?? '?'})`,
      '```',
      clipped,
      '```',
    ].join('\n');
  });

  const escalationLine = escalatedFromModel
    ? `\nNote: Model was automatically escalated from \`${escalatedFromModel}\` because a previous attempt failed verification. Diagnose the root cause carefully rather than applying superficial retries.`
    : '';

  return [
    `## Autonomous Verification Gate Failed (Self-Heal Attempt ${nextHealCount}/${maxHealLoops})`,
    'Your previous run exited cleanly, but one or more mandatory verification gates failed. The task will remain open until every required gate passes.',
    escalationLine,
    '',
    ...sections,
    '',
    '### Instructions',
    '1. Inspect the exact error output above and fix the root cause.',
    '2. Re-run the failing check locally to confirm it passes.',
    '3. Commit all changes cleanly (`git add -A && git commit -m "fix(...): ..."`) before finishing.',
  ].filter(Boolean).join('\n');
}

/**
 * Decide whether a task that failed verification gates should enter an autonomous
 * self-healing loop, escalate models, or halt due to thrashing / exhausted budget.
 */
export function evaluateSelfHeal(options: {
  pipelineId: string;
  taskId: string;
  agentId: string;
  currentModel: string;
  currentHealCount: number;
  maxHealLoops: number;
  failedRuns: GateRunRecord[];
  workingDir: string;
}): HealDecision {
  const db = getDb();
  const fp = computeFailureFingerprint(options.failedRuns, options.workingDir);
  const nextHealCount = options.currentHealCount + 1;

  // Check if we've hit the identical failure signature on the previous heal attempt (thrash detection)
  const memKey = `task:${options.taskId}:last_gate_signature`;
  const prevRow = db.prepare(
    "SELECT value FROM memory WHERE pipeline_id = ? AND layer = 'cycle' AND key = ?",
  ).get(options.pipelineId, memKey) as { value: string } | undefined;

  const thrashDetected = prevRow?.value === fp.signature && options.currentHealCount >= 1;

  if (thrashDetected) {
    return {
      shouldHeal: false,
      reason: `Thrash detected: identical verification failure repeated without progress (${fp.failedGates.join(', ')})`,
      thrashDetected: true,
      nextHealCount,
      escalatedModel: null,
      feedbackPrompt: '',
      signature: fp.signature,
    };
  }

  if (options.currentHealCount >= options.maxHealLoops) {
    return {
      shouldHeal: false,
      reason: `Max self-heal loops (${options.maxHealLoops}) exhausted for gates: ${fp.failedGates.join(', ')}`,
      thrashDetected: false,
      nextHealCount,
      escalatedModel: null,
      feedbackPrompt: '',
      signature: fp.signature,
    };
  }

  // Persist current signature for next-attempt thrash comparison
  db.prepare(`
    INSERT INTO memory (id, pipeline_id, layer, key, value, created_by_task, created_at)
    VALUES (?, ?, 'cycle', ?, ?, ?, ?)
    ON CONFLICT(pipeline_id, layer, key) DO UPDATE SET
      value = excluded.value,
      created_at = excluded.created_at
  `).run(
    `mem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    options.pipelineId,
    memKey,
    fp.signature,
    options.taskId,
    new Date().toISOString(),
  );

  // Model escalation: on 2nd heal loop (or immediately if configured), check agent's escalation_model
  let escalatedModel: string | null = null;
  if (nextHealCount >= 2) {
    const agentRow = db.prepare(
      'SELECT escalation_model FROM agents WHERE id = ?',
    ).get(options.agentId) as { escalation_model: string | null } | undefined;

    const candidate = agentRow?.escalation_model?.trim();
    if (candidate && candidate !== options.currentModel) {
      escalatedModel = candidate;
    }
  }

  const feedbackPrompt = buildSelfHealPrompt(
    options.failedRuns,
    nextHealCount,
    options.maxHealLoops,
    escalatedModel ? options.currentModel : null,
  );

  return {
    shouldHeal: true,
    reason: `Re-entering autonomous fix loop (${nextHealCount}/${options.maxHealLoops})`,
    thrashDetected: false,
    nextHealCount,
    escalatedModel,
    feedbackPrompt,
    signature: fp.signature,
  };
}
