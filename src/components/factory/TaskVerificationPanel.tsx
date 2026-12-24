import { useCallback, useEffect, useState } from 'react';
import type { GateArtifact, GateRunRecord, Task } from '@/types';
import * as api from '@/lib/api';
import { cn } from '@/lib/utils';
import { CardEdgeRail, StreamKineticGlyph } from './StreamKineticGlyph';

interface TaskVerificationPanelProps {
  task: Task;
}

export function TaskVerificationPanel({ task }: TaskVerificationPanelProps) {
  const [runs, setRuns] = useState<GateRunRecord[]>([]);
  const [artifacts, setArtifacts] = useState<GateArtifact[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [task.id]);

  const loadRuns = useCallback(async (isCancelled?: () => boolean) => {
    try {
      const [data, arts] = await Promise.all([
        api.fetchTaskGateRuns(task.id),
        api.fetchTaskGateArtifacts(task.id).catch(() => []),
      ]);
      if (!isCancelled?.()) {
        setRuns(data);
        setArtifacts(arts);
      }
    } catch {
      if (!isCancelled?.()) {
        setRuns([]);
        setArtifacts([]);
      }
    }
  }, [task.id]);

  useEffect(() => {
    let cancelled = false;
    void loadRuns(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadRuns, task.verificationStatus, task.healCount]);

  const handleVerifyNow = async () => {
    setRunning(true);
    setError(null);
    try {
      await api.verifyTaskNow(task.id);
      await loadRuns();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setRunning(false);
    }
  };

  const isHealing = task.verificationStatus === 'healing';
  const isPassed = task.verificationStatus === 'passed';
  const isFailed = task.verificationStatus === 'failed';
  const railRgb: [number, number, number] = isHealing || isFailed
    ? [244, 63, 94]
    : isPassed
      ? [16, 185, 129]
      : [56, 189, 248];
  const glyphHex = isHealing || isFailed ? '#fda4af' : isPassed ? '#6ee7b7' : '#7dd3fc';

  return (
    <div className="relative space-y-3 overflow-hidden rounded-xl border border-white/[0.08] bg-[#08090e] py-4 pr-4 pl-5">
      <CardEdgeRail energized={isHealing || running} rgb={railRgb} steady={!isHealing && !running} />
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border"
            style={{
              backgroundColor: `rgba(${railRgb.join(',')}, 0.1)`,
              borderColor: `rgba(${railRgb.join(',')}, 0.28)`,
            }}
          >
            <StreamKineticGlyph
              animated={isHealing || running}
              color={glyphHex}
              energized={isHealing || running}
              kind={isHealing ? 'healer' : 'qa'}
            />
          </div>
          <span className="font-mono text-[10px] font-semibold tracking-[0.16em] text-zinc-300 uppercase">
            Verification Gates
          </span>
          {task.verificationStatus && task.verificationStatus !== 'none' && (
            <span
              className={cn(
                'rounded-full px-2 py-0.5 font-mono text-[9.5px] uppercase',
                task.verificationStatus === 'passed' && 'bg-emerald-500/15 text-emerald-300',
                task.verificationStatus === 'healing' && 'bg-rose-500/20 text-rose-300',
                task.verificationStatus === 'failed' && 'bg-red-500/20 text-red-300',
                task.verificationStatus === 'running' && 'bg-sky-500/20 text-sky-300',
              )}
            >
              {task.verificationStatus}
            </span>
          )}
        </div>
        <button
          className="cursor-pointer rounded-full border border-white/[0.1] bg-white/[0.04] px-3 py-1 font-mono text-[10px] text-zinc-200 transition hover:border-amber-400/50 hover:text-amber-200 disabled:opacity-50"
          disabled={running}
          onClick={() => void handleVerifyNow()}
          type="button"
        >
          {running ? 'Verifying...' : 'Run Gates Now'}
        </button>
      </div>

      {/* Self-Heal / Escalation Telemetry */}
      {((task.healCount ?? 0) > 0 || task.escalatedFromModel) && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.07] px-2.5 py-1.5 font-mono text-[10px] text-amber-200">
          <span>
            Self-Heal Loops: {task.healCount ?? 0}/{task.maxHealLoops ?? 3}
          </span>
          {task.escalatedFromModel && (
            <span>
              Escalated from {task.escalatedFromModel} to {task.model}
            </span>
          )}
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
          {error}
        </div>
      )}

      {runs.length === 0 ? (
        <p className="font-mono text-[11px] text-zinc-500">
          {task.status === 'completed' && task.verificationStatus === 'none'
            ? 'Unverified: this task completed without any gate checking it. Add gates in the factory view.'
            : 'No verification gate runs recorded yet for this task.'}
        </p>
      ) : (
        <div className="space-y-2">
          {runs.slice(0, 6).map((run) => (
            <div
              key={run.id}
              className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-2.5 font-mono text-[11px]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium text-zinc-200">
                  {run.gateName ?? run.gateId}
                </span>
                <span
                  className={cn(
                    'shrink-0 text-[10px] uppercase',
                    run.status === 'passed' ? 'text-emerald-400' : 'text-rose-400',
                  )}
                >
                  {run.status} ({run.durationMs}ms)
                </span>
              </div>
              {(run.stderr || run.stdout) && (run.status !== 'passed' || run.gateType === 'ai_review') && (
                <pre
                  className={cn(
                    'mt-1.5 max-h-28 overflow-auto rounded bg-black/60 p-2 text-[10px]',
                    run.gateType === 'ai_review' && 'max-h-64 whitespace-pre-wrap',
                    run.status === 'passed' ? 'text-zinc-300' : 'text-rose-200',
                  )}
                >
                  {(run.stderr || run.stdout).slice(0, run.gateType === 'ai_review' ? 3500 : 1200)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}

      {artifacts.length > 0 && (
        <div className="space-y-2 border-t border-white/[0.06] pt-3">
          <div className="font-mono text-[9.5px] font-semibold tracking-[0.14em] text-zinc-400 uppercase">
            Browser QA Evidence ({artifacts.length})
          </div>
          <div className="grid grid-cols-2 gap-2">
            {artifacts.slice(0, 4).map((art) => (
              <a
                key={art.id}
                className="group overflow-hidden rounded-lg border border-white/[0.08] bg-black transition hover:border-sky-400/50"
                href={api.getGateArtifactUrl(art.id)}
                rel="noreferrer"
                target="_blank"
              >
                <img
                  alt="Browser QA capture"
                  className="h-24 w-full object-cover object-top transition group-hover:scale-[1.02]"
                  src={api.getGateArtifactUrl(art.id)}
                />
                <div className="truncate px-2 py-1 font-mono text-[9.5px] text-zinc-400">
                  {String(art.meta.url ?? art.createdAt.slice(11, 19))}
                </div>
              </a>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
