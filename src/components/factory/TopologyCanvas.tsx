import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Agent, PipelineStage, Task } from '@/types';
import { cn } from '@/lib/utils';
import { CardEdgeRail, StreamKineticGlyph, inferKineticKind } from './StreamKineticGlyph';

interface TopologyCanvasProps {
  tasks: Task[];
  stages: PipelineStage[];
  agents: Agent[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onApproveTask: (taskId: string) => void;
  onRejectTask: (taskId: string) => void;
  onStartTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
}

interface WireEdge {
  id: string;
  d: string;
  color: string;
  animated: boolean;
}

interface StageBucket {
  key: string;
  index: number;
  name: string;
  color: string;
  tasks: Task[];
}

function getPodTone(task: Task): {
  podClass: string;
  dotColor: string;
  rgb: [number, number, number];
  wireColor: string;
  label: string;
  pulse: boolean;
} {
  if (task.verificationStatus === 'healing') {
    return {
      podClass: 'spatial-pod-healing',
      dotColor: '#FB7185',
      rgb: [244, 63, 94],
      wireColor: '#F43F5E',
      label: `Heal ${task.healCount ?? 1}/${task.maxHealLoops ?? 3}`,
      pulse: true,
    };
  }
  switch (task.status) {
    case 'running':
      return {
        podClass: 'spatial-pod-running',
        dotColor: '#34D399',
        rgb: [16, 185, 129],
        wireColor: '#10B981',
        label: task.verificationStatus === 'running' ? 'Verifying' : 'Active',
        pulse: true,
      };
    case 'completed':
      return {
        podClass: 'spatial-pod-verified',
        dotColor: '#10B981',
        rgb: [16, 185, 129],
        wireColor: '#10B981',
        label: task.verificationStatus === 'passed' ? 'Verified' : task.verificationStatus === 'none' ? 'Unverified' : 'Done',
        pulse: false,
      };
    case 'awaiting_approval':
      return {
        podClass: 'spatial-pod-awaiting',
        dotColor: '#F59E0B',
        rgb: [245, 158, 11],
        wireColor: '#F59E0B',
        label: 'Approval',
        pulse: true,
      };
    case 'failed':
    case 'blocked':
    case 'rejected':
    case 'auth_required':
      return {
        podClass: 'spatial-pod-healing',
        dotColor: '#EF4444',
        rgb: [239, 68, 68],
        wireColor: '#EF4444',
        label: task.status === 'auth_required' ? 'Re-Auth' : task.status,
        pulse: false,
      };
    case 'rate_limited':
      return {
        podClass: 'spatial-pod-awaiting',
        dotColor: '#F59E0B',
        rgb: [245, 158, 11],
        wireColor: '#F59E0B',
        label: 'Rate Hold',
        pulse: false,
      };
    default: {
      return {
        podClass: '',
        dotColor: '#94A3B8',
        rgb: [148, 163, 184],
        wireColor: 'rgba(148, 163, 184, 0.3)',
        label: task.status === 'skipped' ? 'Skipped' : 'Queued',
        pulse: false,
      };
    }
  }
}

export function TopologyCanvas({
  tasks,
  stages,
  agents,
  selectedTaskId,
  onSelectTask,
  onApproveTask,
  onRejectTask,
  onStartTask,
  onRetryTask,
}: TopologyCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [wires, setWires] = useState<WireEdge[]>([]);
  const [svgSize, setSvgSize] = useState({ width: 0, height: 0 });

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const buckets = useMemo<StageBucket[]>(() => {
    const byIndex = new Map<number, StageBucket>();
    const sortedStages = [...stages].sort((a, b) => a.sortOrder - b.sortOrder);

    sortedStages.forEach((st, idx) => {
      byIndex.set(idx, {
        key: st.id,
        index: idx,
        name: st.name,
        color: st.color || '#38BDF8',
        tasks: [],
      });
    });

    for (const task of tasks) {
      let bucket: StageBucket | undefined;
      if (task.stageId) {
        bucket = Array.from(byIndex.values()).find((b) => b.key === task.stageId);
      }
      if (!bucket) {
        bucket = byIndex.get(task.stage);
      }
      if (!bucket) {
        bucket = {
          key: `stage-${task.stage}`,
          index: task.stage,
          name: `Stage ${task.stage + 1}`,
          color: '#38BDF8',
          tasks: [],
        };
        byIndex.set(task.stage, bucket);
      }
      bucket.tasks.push(task);
    }

    // Only keep stages that have tasks (or all stages if no tasks yet) to eliminate empty Jira columns!
    const all = Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
    const nonEmpty = all.filter((b) => b.tasks.length > 0);
    return nonEmpty.length > 0 ? nonEmpty : all;
  }, [stages, tasks]);

  const recomputeWires = useMemo(
    () => () => {
      const root = containerRef.current;
      if (!root) return;
      const rootRect = root.getBoundingClientRect();
      const scrollLeft = root.scrollLeft;
      const scrollTop = root.scrollTop;

      setSvgSize({
        width: Math.max(root.scrollWidth, root.clientWidth),
        height: Math.max(root.scrollHeight, root.clientHeight),
      });

      const taskMap = new Map(tasks.map((t) => [t.id, t]));
      const nextWires: WireEdge[] = [];

      for (const task of tasks) {
        const targetEl = nodeRefs.current.get(task.id);
        if (!targetEl) continue;
        const tRect = targetEl.getBoundingClientRect();
        const tx = tRect.left - rootRect.left + scrollLeft;
        const ty = tRect.top - rootRect.top + scrollTop + tRect.height / 2;

        for (const depId of task.dependsOn) {
          const sourceEl = nodeRefs.current.get(depId);
          const sourceTask = taskMap.get(depId);
          if (!sourceEl || !sourceTask) continue;
          const sRect = sourceEl.getBoundingClientRect();
          const sx = sRect.right - rootRect.left + scrollLeft;
          const sy = sRect.top - rootRect.top + scrollTop + sRect.height / 2;

          const dx = Math.max(36, Math.abs(tx - sx) * 0.45);
          const d = `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`;

          const targetTone = getPodTone(task);
          const sourceTone = getPodTone(sourceTask);
          const animated = task.status === 'running' || task.verificationStatus === 'healing' || sourceTask.status === 'running';
          const color = animated
            ? targetTone.wireColor
            : sourceTask.status === 'completed'
              ? sourceTone.wireColor
              : 'rgba(148, 163, 184, 0.25)';

          nextWires.push({
            id: `${depId}->${task.id}`,
            d,
            color,
            animated,
          });
        }
      }

      setWires(nextWires);
    },
    [tasks],
  );

  useLayoutEffect(() => {
    recomputeWires();
  }, [buckets, recomputeWires]);

  useEffect(() => {
    const root = containerRef.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => recomputeWires());
    ro.observe(root);
    window.addEventListener('resize', recomputeWires);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', recomputeWires);
    };
  }, [recomputeWires]);

  return (
    <div
      ref={containerRef}
      className="reactor-void relative flex-1 overflow-auto px-6 pt-8 pb-24"
      onClick={(e) => {
        if (e.target === e.currentTarget && selectedTaskId) {
          onSelectTask(selectedTaskId);
        }
      }}
    >
      {/* Layered Luminous SVG Bezier Energy Conduits */}
      {wires.length > 0 && (
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute top-0 left-0 z-0"
          height={svgSize.height}
          width={svgSize.width}
        >
          {wires.map((w) => (
            <g key={w.id}>
              <path
                d={w.d}
                fill="none"
                stroke={w.color}
                strokeLinecap="round"
                strokeOpacity={w.animated ? 0.24 : 0.14}
                strokeWidth={w.animated ? 10 : 7}
              />
              <path
                className={w.animated ? 'animate-hud-beam' : undefined}
                d={w.d}
                fill="none"
                stroke={w.color}
                strokeLinecap="round"
                strokeOpacity={w.animated ? 0.9 : 0.55}
                strokeWidth={w.animated ? 2.2 : 1.5}
              />
            </g>
          ))}
        </svg>
      )}

      {/* Horizontal Spatial Flow Columns (No Jira Boxes!) */}
      <div className="relative z-10 flex min-h-full min-w-max items-center justify-start gap-12 px-2">
        {buckets.map((bucket) => (
          <div key={bucket.key} className="flex w-[264px] shrink-0 flex-col gap-4">
            {/* Whisper-clean stage phase label */}
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: bucket.color, boxShadow: `0 0 10px ${bucket.color}` }}
                />
                <span className="font-mono text-[11px] font-medium tracking-[0.14em] text-zinc-400 uppercase">
                  Wave {bucket.index + 1} / {bucket.name}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {bucket.tasks.length > 1 && (
                  <span className="rounded-full border border-sky-500/25 bg-sky-500/[0.08] px-1.5 py-0.5 font-mono text-[9px] text-sky-300 uppercase">
                    Parallel
                  </span>
                )}
                <span className="font-mono text-[10px] text-zinc-500 tabular-nums">
                  {bucket.tasks.filter((t) => t.status === 'completed').length}/{bucket.tasks.length}
                </span>
              </div>
            </div>

            {/* Spatial Glass Agent Pods */}
            <div className="flex flex-col gap-3.5">
              {bucket.tasks.map((task) => {
                const agent = agentMap.get(task.agentId);
                const tone = getPodTone(task);
                const isSelected = selectedTaskId === task.id;
                const modelShort = task.model.includes(':') ? task.model.split(':')[1] : task.model;

                const kineticKind = inferKineticKind({
                  name: task.name,
                  agentId: task.agentId,
                  ownedPaths: task.ownedPaths,
                  status: task.status,
                  verificationStatus: task.verificationStatus,
                });

                return (
                  <div
                    key={task.id}
                    ref={(el) => {
                      if (el) nodeRefs.current.set(task.id, el);
                      else nodeRefs.current.delete(task.id);
                    }}
                    className={cn(
                      'reactor-card group relative cursor-pointer overflow-hidden rounded-xl py-3.5 pr-4 pl-4 text-left transition',
                      tone.podClass,
                      isSelected && 'ring-1 ring-amber-400/90',
                    )}
                    onClick={() => onSelectTask(task.id)}
                    role="button"
                    style={{ borderColor: `rgba(${tone.rgb.join(',')}, ${tone.pulse ? 0.42 : 0.18})` }}
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectTask(task.id);
                      }
                    }}
                  >
                    <CardEdgeRail
                      energized={tone.pulse}
                      rgb={tone.rgb}
                      steady={task.status === 'completed'}
                    />

                    {/* Header: Kinetic Role Glyph + Task Title + Pulsing Status Halo */}
                    <div className="flex items-start gap-2.5">
                      <div
                        className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
                        style={{
                          backgroundColor: `rgba(${tone.rgb.join(',')}, 0.1)`,
                          borderColor: `rgba(${tone.rgb.join(',')}, 0.26)`,
                        }}
                      >
                        <StreamKineticGlyph
                          animated={tone.pulse}
                          color={tone.dotColor}
                          energized={tone.pulse}
                          kind={kineticKind}
                        />
                      </div>
                      <h3 className="font-ui line-clamp-2 flex-1 text-[13px] font-semibold leading-snug text-zinc-100">
                        {task.name}
                      </h3>
                      <span className="relative mt-1 flex h-2 w-2 shrink-0">
                        {tone.pulse && (
                          <span
                            className="animate-hud-ping absolute inline-flex h-full w-full rounded-full"
                            style={{ backgroundColor: tone.dotColor }}
                          />
                        )}
                        <span
                          className="relative inline-flex h-2 w-2 rounded-full"
                          style={{ backgroundColor: tone.dotColor, boxShadow: `0 0 10px ${tone.dotColor}` }}
                        />
                      </span>
                    </div>

                    {/* Agent + Model Telemetry Line */}
                    <div className="mt-3 flex items-center justify-between gap-2 font-mono text-[11px]">
                      <span className="truncate text-zinc-400">
                        <span className="text-zinc-500">Agent:</span>{' '}
                        <span className="text-zinc-200">{agent?.name ?? task.agentId}</span>
                        <span className="mx-1.5 text-zinc-600">/</span>
                        <span className="text-zinc-400">{modelShort}</span>
                        {task.escalatedFromModel && (
                          <span className="ml-1 text-amber-300" title={`Escalated from ${task.escalatedFromModel}`}>
                            UP
                          </span>
                        )}
                      </span>
                      <span
                        className="shrink-0 font-mono text-[10px] tracking-wide uppercase"
                        style={{ color: tone.dotColor }}
                      >
                        {tone.label}
                      </span>
                    </div>

                    {/* Micro Metrics / Verification Dots Row */}
                    <div className="mt-2.5 flex items-center justify-between border-t border-white/[0.06] pt-2 font-mono text-[10px] text-zinc-500 tabular-nums">
                      <span className="flex items-center gap-1.5">
                        {task.verificationStatus && task.verificationStatus !== 'none' ? (
                          <span
                            className={cn(
                              'rounded px-1.5 py-0.5 text-[10px]',
                              task.verificationStatus === 'passed' && 'bg-emerald-500/15 text-emerald-300',
                              task.verificationStatus === 'healing' && 'bg-rose-500/20 text-rose-300',
                              task.verificationStatus === 'failed' && 'bg-red-500/20 text-red-300',
                              task.verificationStatus === 'running' && 'bg-sky-500/20 text-sky-300',
                            )}
                          >
                            gate:{task.verificationStatus}
                          </span>
                        ) : (
                          <span>{task.duration ?? (task.costUsd ? `$${task.costUsd.toFixed(3)}` : 'ready')}</span>
                        )}
                        {(task.pendingQuestions ?? 0) > 0 && (
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-300">
                            {task.pendingQuestions} Q
                          </span>
                        )}
                      </span>

                      <span className="flex items-center gap-1.5">
                        {task.worktreeStatus === 'merged' && (
                          <span className="text-emerald-400">merged</span>
                        )}
                        {task.status === 'queued' && (
                          <button
                            className="rounded border border-white/10 bg-white/[0.05] px-2 py-0.5 text-[10px] text-zinc-200 transition hover:border-amber-400/50 hover:text-amber-200"
                            onClick={(e) => {
                              e.stopPropagation();
                              onStartTask(task.id);
                            }}
                            type="button"
                          >
                            Run
                          </button>
                        )}
                        {(task.status === 'failed' || task.status === 'blocked' || task.status === 'auth_required') && (
                          <button
                            className="rounded border border-rose-400/40 bg-rose-500/15 px-2 py-0.5 text-[10px] text-rose-200 transition hover:bg-rose-500/25"
                            onClick={(e) => {
                              e.stopPropagation();
                              onRetryTask(task.id);
                            }}
                            type="button"
                          >
                            Retry
                          </button>
                        )}
                      </span>
                    </div>

                    {/* Inline Approval Gate Controls (only when awaiting approval) */}
                    {task.status === 'awaiting_approval' && (
                      <div className="mt-3 flex items-center gap-2">
                        <button
                          className="flex-1 rounded-lg bg-amber-500 py-1.5 font-ui text-xs font-semibold text-black transition hover:bg-amber-400"
                          onClick={(e) => {
                            e.stopPropagation();
                            onApproveTask(task.id);
                          }}
                          type="button"
                        >
                          Approve
                        </button>
                        <button
                          className="flex-1 rounded-lg border border-white/10 bg-white/[0.05] py-1.5 font-ui text-xs font-medium text-zinc-300 transition hover:bg-white/[0.12]"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRejectTask(task.id);
                          }}
                          type="button"
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
