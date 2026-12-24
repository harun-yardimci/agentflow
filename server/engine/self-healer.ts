import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getDb } from '../db/connection.js';
import { getProviderKey } from '../lib/provider-utils.js';
import { REVIEW_UNAVAILABLE_EXIT } from './review-gate.js';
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

/** Normalize stderr/stdout text by stripping volatile timestamps, ephemeral loopback ports, durations, and hex hashes. */
function normalizeDiagnostic(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, '<ts>')
    .replace(/\b(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}\b/gi, '$1:<port>')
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

export interface VisualArtifactContext {
  gateRunId: string;
  filePath: string;
  meta: Record<string, unknown>;
}

/** Collect screenshot/visual artifacts captured for the given failed gate run IDs */
export function loadVisualArtifactsForRuns(failedRuns: GateRunRecord[]): VisualArtifactContext[] {
  if (failedRuns.length === 0) return [];
  try {
    const db = getDb();
    const ids = failedRuns.map((r) => r.id);
    const rows = db
      .prepare(
        `SELECT gate_run_id, file_path, meta_json
         FROM gate_artifacts
         WHERE gate_run_id IN (${ids.map(() => '?').join(',')})
         ORDER BY created_at DESC
         LIMIT 4`,
      )
      .all(...ids) as Array<{ gate_run_id: string; file_path: string; meta_json: string }>;

    return rows.map((r) => {
      let meta: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(r.meta_json || '{}') as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          meta = parsed as Record<string, unknown>;
        }
      } catch { /* ignore */ }
      return {
        gateRunId: r.gate_run_id,
        filePath: r.file_path,
        meta,
      };
    });
  } catch {
    return [];
  }
}

/** Build a structured self-healing follow-up prompt containing exact failing gates, stderr, and vision screenshots. */
export function buildSelfHealPrompt(
  failedRuns: GateRunRecord[],
  nextHealCount: number,
  maxHealLoops: number,
  escalatedFromModel: string | null,
  visualArtifacts: VisualArtifactContext[] = [],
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

  const visionSection = visualArtifacts.length > 0
    ? [
        '',
        '### Visual QA Screenshots (Vision Self-Heal)',
        'Headless Browser QA captured failure screenshot(s). Inspect them directly with your file/image reading tool to diagnose broken layout, blank renders, or visual regressions:',
        ...visualArtifacts.map((art) => {
          const urlNote = typeof art.meta.url === 'string' ? ` (${art.meta.url})` : '';
          return `- Screenshot PNG: \`${art.filePath}\`${urlNote}`;
        }),
      ].join('\n')
    : '';

  const escalationLine = escalatedFromModel
    ? `\nNote: Model was automatically escalated from \`${escalatedFromModel}\` because a previous attempt failed verification. Diagnose the root cause carefully rather than applying superficial retries.`
    : '';

  return [
    `## Autonomous Verification Gate Failed (Self-Heal Attempt ${nextHealCount}/${maxHealLoops})`,
    'Your previous run exited cleanly, but one or more mandatory verification gates failed. The task will remain open until every required gate passes.',
    escalationLine,
    '',
    ...sections,
    visionSection,
    '',
    '### Instructions',
    '1. Inspect the exact error output (and any Visual QA screenshot PNGs above) and fix the root cause.',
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

  if (options.failedRuns.length > 0
    && options.failedRuns.every((run) => run.gateType === 'ai_review' && run.exitCode === REVIEW_UNAVAILABLE_EXIT)) {
    return {
      shouldHeal: false,
      reason: `AI review could not run, so the change is not approved. ${options.failedRuns[0]!.stderr.slice(0, 600)}`,
      thrashDetected: false,
      nextHealCount,
      escalatedModel: null,
      feedbackPrompt: '',
      signature: fp.signature,
    };
  }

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

  // Model escalation: on 2nd heal loop, check agent's escalation_model AND verify its provider/model are enabled
  let escalatedModel: string | null = null;
  if (nextHealCount >= 2) {
    const agentRow = db.prepare(
      'SELECT escalation_model FROM agents WHERE id = ?',
    ).get(options.agentId) as { escalation_model: string | null } | undefined;

    const candidate = agentRow?.escalation_model?.trim();
    if (candidate && candidate !== options.currentModel) {
      let candidateEnabled = true;
      try {
        const providerKey = getProviderKey(candidate);
        const provSetting = db
          .prepare('SELECT value FROM settings WHERE key = ?')
          .get(`provider_${providerKey}_enabled`) as { value: string } | undefined;
        if (provSetting?.value === 'false') {
          candidateEnabled = false;
        }
        if (candidateEnabled) {
          const totalModels = db
            .prepare('SELECT COUNT(*) AS cnt FROM models WHERE provider = ?')
            .get(providerKey) as { cnt: number };
          if (totalModels.cnt > 0) {
            const modelRow = db
              .prepare('SELECT enabled FROM models WHERE id = ?')
              .get(candidate) as { enabled: number } | undefined;
            if (modelRow && modelRow.enabled !== 1) {
              candidateEnabled = false;
            }
          }
        }
      } catch { /* non-fatal in minimal test DBs */ }

      if (candidateEnabled) {
        escalatedModel = candidate;
      }
    }
  }

  // Stage visual QA screenshots inside `<workingDir>/.agentflow/qa-artifacts/` when possible so
  // worktree/container-sandboxed agents can read them via relative workspace paths.
  const rawVisualArtifacts = loadVisualArtifactsForRuns(options.failedRuns);
  const visualArtifacts = rawVisualArtifacts.map((art) => {
    if (options.workingDir && existsSync(options.workingDir) && existsSync(art.filePath)) {
      try {
        const relDir = join('.agentflow', 'qa-artifacts');
        const targetDir = join(options.workingDir, relDir);
        mkdirSync(targetDir, { recursive: true });
        const fileName = basename(art.filePath).replace(/[^a-zA-Z0-9._-]/g, '_');
        const destAbs = join(targetDir, fileName);
        copyFileSync(art.filePath, destAbs);
        return { ...art, filePath: `${relDir}/${fileName}`.replace(/\\/g, '/') };
      } catch {
        return art;
      }
    }
    return art;
  });

  const feedbackPrompt = buildSelfHealPrompt(
    options.failedRuns,
    nextHealCount,
    options.maxHealLoops,
    escalatedModel ? options.currentModel : null,
    visualArtifacts,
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
