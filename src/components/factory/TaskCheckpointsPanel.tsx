import { useCallback, useEffect, useState } from 'react';
import type { Task, TaskCheckpoint } from '@/types';
import * as api from '@/lib/api';
import { CardEdgeRail } from './StreamKineticGlyph';

interface TaskCheckpointsPanelProps {
  task: Task;
  onForked?: (forkedTaskId: string) => void;
  onMutated?: () => Promise<void> | void;
}

export function TaskCheckpointsPanel({ task, onForked, onMutated }: TaskCheckpointsPanelProps) {
  const [checkpoints, setCheckpoints] = useState<TaskCheckpoint[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRollbackId, setConfirmRollbackId] = useState<string | null>(null);
  const [forkTargetId, setForkTargetId] = useState<string | null>(null);
  const [forkDirective, setForkDirective] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isRunning = task.status === 'running';

  useEffect(() => {
    setConfirmRollbackId(null);
    setForkTargetId(null);
    setForkDirective('');
    setNotice(null);
    setError(null);
  }, [task.id]);

  const load = useCallback(async (isCancelled?: () => boolean) => {
    try {
      const data = await api.fetchTaskCheckpoints(task.id);
      if (!isCancelled?.()) {
        setCheckpoints(data);
      }
    } catch {
      if (!isCancelled?.()) {
        setCheckpoints([]);
      }
    }
  }, [task.id]);

  useEffect(() => {
    let cancelled = false;
    void load(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [load, task.status, task.verificationStatus]);

  const handleSnapshot = async () => {
    setBusy('snapshot');
    setError(null);
    setNotice(null);
    try {
      const created = await api.createTaskCheckpoint(task.id);
      setCheckpoints((prev) => [created, ...prev]);
      setNotice(`Captured snapshot ${created.gitSha.slice(0, 7)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create checkpoint');
    } finally {
      setBusy(null);
    }
  };

  const handleRollback = async (cp: TaskCheckpoint) => {
    if (isRunning) return;
    setBusy(`rb:${cp.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.rollbackTaskCheckpoint(task.id, cp.id);
      setConfirmRollbackId(null);
      await onMutated?.();
      setNotice(`Rolled back workspace to ${cp.label} (${cp.gitSha.slice(0, 7)})`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rollback failed');
    } finally {
      setBusy(null);
    }
  };

  const handleFork = async (cp: TaskCheckpoint) => {
    if (!forkDirective.trim()) return;
    setBusy(`fk:${cp.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await api.forkTaskCheckpoint(task.id, cp.id, {
        directive: forkDirective.trim(),
        autoStart: false,
      });
      setForkTargetId(null);
      setForkDirective('');
      await onMutated?.();
      setNotice(`Forked onto branch ${res.branchName}`);
      onForked?.(res.forkedTaskId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Fork failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="relative space-y-3 overflow-hidden rounded-xl border border-white/[0.08] bg-[#08090e] py-4 pr-4 pl-5">
      <CardEdgeRail rgb={[167, 139, 250]} steady />
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-full bg-violet-400 shadow-[0_0_8px_#a78bfa]" />
          <span className="font-mono text-[10px] font-semibold tracking-[0.16em] text-zinc-300 uppercase">
            Time-Travel Checkpoints ({checkpoints.length})
          </span>
        </div>
        <button
          className="cursor-pointer rounded-full border border-white/[0.1] bg-white/[0.04] px-3 py-1 font-mono text-[10px] text-zinc-200 transition hover:border-violet-400/50 hover:text-violet-200 disabled:opacity-50"
          disabled={busy === 'snapshot'}
          onClick={() => void handleSnapshot()}
          type="button"
        >
          {busy === 'snapshot' ? 'Saving...' : '+ Snapshot'}
        </button>
      </div>

      {notice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 font-mono text-[10.5px] text-emerald-200">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 font-mono text-[10.5px] text-rose-200">
          {error}
        </div>
      )}

      {checkpoints.length === 0 ? (
        <p className="font-mono text-[11px] text-zinc-500">
          Auto-checkpoints are captured before each run and after passing verification gates.
        </p>
      ) : (
        <div className="space-y-2">
          {checkpoints.slice(0, 6).map((cp) => (
            <div
              key={cp.id}
              className="space-y-2 rounded-lg border border-white/[0.06] bg-[#050609] p-2.5 font-mono text-[11px]"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate font-medium text-zinc-200">{cp.label}</div>
                  <div className="truncate text-[10px] text-zinc-500">
                    {cp.gitSha.slice(0, 7)} · {cp.branchName || 'HEAD'} · {cp.createdAt.slice(11, 19)}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {confirmRollbackId === cp.id ? (
                    <>
                      <button
                        className="cursor-pointer rounded-full bg-amber-400 px-2.5 py-0.5 text-[10px] font-semibold text-black transition hover:bg-amber-300 disabled:opacity-50"
                        disabled={busy === `rb:${cp.id}` || isRunning}
                        onClick={() => void handleRollback(cp)}
                        type="button"
                      >
                        {busy === `rb:${cp.id}` ? '...' : 'Confirm'}
                      </button>
                      <button
                        className="cursor-pointer rounded-full border border-white/[0.1] px-2 py-0.5 text-[10px] text-zinc-400 hover:text-white"
                        onClick={() => setConfirmRollbackId(null)}
                        type="button"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      className="cursor-pointer rounded-full border border-amber-400/35 bg-amber-500/10 px-2.5 py-0.5 text-[10px] text-amber-200 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-45"
                      disabled={busy === `rb:${cp.id}` || isRunning}
                      onClick={() => {
                        setForkTargetId(null);
                        setConfirmRollbackId(cp.id);
                      }}
                      title={isRunning ? 'Stop the running task before rolling back' : 'Restore workspace to this checkpoint'}
                      type="button"
                    >
                      Rollback
                    </button>
                  )}
                  <button
                    className="cursor-pointer rounded-full border border-violet-400/35 bg-violet-500/10 px-2.5 py-0.5 text-[10px] text-violet-200 transition hover:bg-violet-500/20"
                    onClick={() => {
                      setConfirmRollbackId(null);
                      setForkTargetId((cur) => (cur === cp.id ? null : cp.id));
                    }}
                    type="button"
                  >
                    Fork
                  </button>
                </div>
              </div>

              {forkTargetId === cp.id && (
                <div className="space-y-2 border-t border-white/[0.06] pt-2">
                  <input
                    className="w-full rounded-lg border border-white/[0.1] bg-[#08090e] px-2.5 py-1.5 font-mono text-[11px] text-white placeholder:text-zinc-500 outline-none focus:border-violet-400/60"
                    onChange={(e) => setForkDirective(e.target.value)}
                    placeholder="New steering instruction for forked branch..."
                    value={forkDirective}
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      className="cursor-pointer rounded-full px-2.5 py-1 text-[10px] text-zinc-400 hover:text-white"
                      onClick={() => setForkTargetId(null)}
                      type="button"
                    >
                      Cancel
                    </button>
                    <button
                      className="cursor-pointer rounded-full bg-violet-400 px-3 py-1 text-[10px] font-semibold text-black hover:bg-violet-300 disabled:opacity-50"
                      disabled={busy === `fk:${cp.id}` || !forkDirective.trim()}
                      onClick={() => void handleFork(cp)}
                      type="button"
                    >
                      {busy === `fk:${cp.id}` ? 'Forking...' : 'Create Fork Branch'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
