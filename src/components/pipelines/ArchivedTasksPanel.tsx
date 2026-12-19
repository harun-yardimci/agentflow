import { useCallback, useEffect, useState } from 'react';
import type { Agent, Task } from '@/types';
import * as api from '@/lib/api';
import { Badge, Button } from '@/components/ui';
import { CrewAvatar } from '@/components/atoms/CrewAvatar';
import { formatStatus, statusToTone } from '@/lib/utils';
import { cn } from '@/lib/utils';
import { StatusDot } from '@/components/ui';

function getArchivedReasonLabel(worktreeStatus: string | null): string | null {
  if (worktreeStatus === 'merged_with_parent') return 'merged with parent';
  if (worktreeStatus === 'archived_with_parent') return 'archived with parent';
  if (worktreeStatus === 'cleaned') return 'workspace cleaned';
  if (worktreeStatus === 'cleaned_missing_path') return 'workspace metadata cleaned';
  if (worktreeStatus === 'cleanup_blocked_dirty') return 'cleanup blocked (dirty worktree)';
  return null;
}

interface ArchivedTasksPanelProps {
  pipelineId: string;
  agents: Agent[];
  onClose: () => void;
  onUnarchive: (taskId: string) => Promise<void>;
}

export function ArchivedTasksPanel({
  pipelineId,
  agents,
  onClose,
  onUnarchive,
}: ArchivedTasksPanelProps) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const data = await api.fetchArchivedTasks(pipelineId);
      setTasks(data);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [pipelineId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const handleUnarchive = async (taskId: string) => {
    await onUnarchive(taskId);
    setTasks((prev) => prev.filter((t) => t.id !== taskId));
  };

  return (
    <div className="animate-fade-in font-ui shrink-0 border-t border-white/[0.09] bg-[#040508]/98 shadow-[0_-16px_48px_rgba(0,0,0,0.85)] backdrop-blur-2xl">
      <div className="flex items-center justify-between border-b border-white/[0.07] bg-[#06070b] px-5 py-3">
        <div className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-full bg-zinc-400" />
          <span className="font-mono text-[10.5px] font-semibold tracking-[0.16em] text-zinc-200 uppercase">
            Archived Tasks
          </span>
          <Badge size="sm" tone="neutral">
            {tasks.length}
          </Badge>
        </div>
        <Button onClick={onClose} size="sm" variant="secondary">
          Hide
        </Button>
      </div>

      <div className="max-h-[320px] overflow-y-auto px-5 py-3">
        {loading ? (
          <div className="py-6 text-center font-mono text-xs text-zinc-500">
            Loading...
          </div>
        ) : tasks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-white/[0.09] bg-[#06070b] px-4 py-6 text-center">
            <p className="font-mono text-xs text-zinc-400">No archived tasks.</p>
          </div>
        ) : (
          <div className="space-y-2">
            {tasks.map((task) => {
              const agent = agents.find((a) => a.id === task.agentId);
              return (
                <div
                  key={task.id}
                  className="flex items-center gap-3 rounded-xl border border-white/[0.07] bg-[#08090e] px-3.5 py-2.5"
                >
                  <CrewAvatar
                    seed={agent?.avatarSeed || agent?.name || task.agentId}
                    size="xs"
                    name={agent?.name}
                    title={agent?.title}
                    className="shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-ui text-xs font-semibold text-zinc-100">
                      {task.name}
                    </p>
                    <div className="mt-0.5 flex items-center gap-2 font-mono text-[10px] text-zinc-500">
                      <StatusDot size="sm" tone={statusToTone(task.status)} />
                      <span className="capitalize">{formatStatus(task.status)}</span>
                      {getArchivedReasonLabel(task.worktreeStatus ?? null) && (
                        <span className="text-zinc-400">
                          {getArchivedReasonLabel(task.worktreeStatus ?? null)}
                        </span>
                      )}
                      {task.archivedAt && (
                        <span className="text-zinc-500">
                          archived {task.archivedAt}
                        </span>
                      )}
                    </div>
                    {task.sourceTaskId && (
                      <p className="mt-1 truncate font-mono text-[10px] text-zinc-500">
                        lifecycle owner:{' '}
                        {task.sourceTaskName ?? task.sourceTaskId}
                      </p>
                    )}
                  </div>
                  <Button
                    className="h-7 shrink-0 px-2.5 text-[10px]"
                    onClick={() => handleUnarchive(task.id)}
                    size="sm"
                    variant="secondary"
                  >
                    Restore
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
