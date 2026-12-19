import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { Task, TaskLiveDiff } from '@/types';
import * as api from '@/lib/api';
import { Badge, Button, Input } from '@/components/ui';

interface TaskLiveSteerPanelProps {
  task: Task;
  onSteered?: () => Promise<void> | void;
}

export function TaskLiveSteerPanel({ task, onSteered }: TaskLiveSteerPanelProps): JSX.Element {
  const [liveDiff, setLiveDiff] = useState<TaskLiveDiff | null>(null);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [directive, setDirective] = useState('');
  const [steering, setSteering] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);
  const inFlightRef = useRef(false);

  const loadDiff = useCallback(async (manual = false) => {
    if (!manual && inFlightRef.current) return;
    const reqId = ++reqIdRef.current;
    inFlightRef.current = true;
    if (manual) setManualRefreshing(true);
    try {
      const data = await api.fetchTaskLiveDiff(task.id);
      if (reqId === reqIdRef.current) {
        setLiveDiff(data);
      }
    } catch {
      // Non-fatal if worktree isn't materialized yet
    } finally {
      if (reqId === reqIdRef.current) {
        inFlightRef.current = false;
        if (manual) setManualRefreshing(false);
      }
    }
  }, [task.id]);

  // Reset per-task panel state immediately whenever the user switches tasks or unmounts
  useEffect(() => {
    reqIdRef.current += 1;
    inFlightRef.current = false;
    setLiveDiff(null);
    setDirective('');
    setFeedback(null);
    setError(null);
    setManualRefreshing(false);
    return () => {
      reqIdRef.current += 1;
      inFlightRef.current = false;
    };
  }, [task.id]);

  useEffect(() => {
    void loadDiff(false);
    if (task.status !== 'running') return undefined;
    const timer = setInterval(() => void loadDiff(false), 4000);
    return () => clearInterval(timer);
  }, [loadDiff, task.status]);

  const handleSteer = async () => {
    if (!directive.trim()) return;
    setSteering(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await api.steerTaskMidRun(task.id, directive.trim());
      setDirective('');
      setFeedback(res.summary);
      await onSteered?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Steering failed');
    } finally {
      setSteering(false);
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-white/[0.08] bg-[#06070b] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-mono text-[10px] font-semibold tracking-[0.16em] text-amber-300 uppercase">
            Live Worktree Diff &amp; Mid-Run Steer
          </div>
          <p className="mt-0.5 text-[11px] text-zinc-400">
            Inspect active file mutations in real time and interrupt/redirect the agent without losing its worktree.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge size="sm" tone={liveDiff && liveDiff.changedFilesCount > 0 ? 'info' : 'neutral'}>
            {liveDiff ? `${liveDiff.changedFilesCount} file(s)` : 'Clean'}
          </Badge>
          <Button
            disabled={manualRefreshing}
            onClick={() => void loadDiff(true)}
            size="sm"
            variant="ghost"
          >
            {manualRefreshing ? 'Refreshing...' : 'Refresh Diff'}
          </Button>
        </div>
      </div>

      {/* Mid-run steering input */}
      <div className="flex items-center gap-2">
        <Input
          aria-label="Mid-run steering directive"
          onChange={(e) => setDirective(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && directive.trim() && !steering) {
              void handleSteer();
            }
          }}
          placeholder={
            task.status === 'running'
              ? 'Interrupt & steer running agent (e.g. switch to zod validation, keep existing tests)...'
              : 'Inject steering directive and resume on this worktree...'
          }
          size="sm"
          value={directive}
        />
        <Button
          disabled={steering || !directive.trim()}
          onClick={() => void handleSteer()}
          size="sm"
          variant="primary"
        >
          {steering ? 'Steering...' : task.status === 'running' ? 'Interrupt & Steer' : 'Steer & Run'}
        </Button>
      </div>

      {feedback && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 font-mono text-[11px] text-emerald-200">
          {feedback}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 font-mono text-[11px] text-rose-200">
          {error}
        </div>
      )}

      {liveDiff && liveDiff.changedFiles.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {liveDiff.changedFiles.slice(0, 12).map((f) => (
              <span
                key={f}
                className="rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 font-mono text-[10px] text-zinc-300"
              >
                {f}
              </span>
            ))}
          </div>
          {liveDiff.diff && (
            <pre className="max-h-56 overflow-auto rounded-lg border border-white/[0.07] bg-[#040508] p-3 font-mono text-[10.5px] leading-relaxed text-zinc-300">
              {liveDiff.diff.split('\n').slice(0, 160).map((line, idx) => (
                <div
                  key={idx}
                  className={
                    line.startsWith('+') && !line.startsWith('+++')
                      ? 'text-emerald-300'
                      : line.startsWith('-') && !line.startsWith('---')
                        ? 'text-rose-300'
                        : line.startsWith('@@')
                          ? 'text-sky-300'
                          : 'text-zinc-400'
                  }
                >
                  {line || ' '}
                </div>
              ))}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
