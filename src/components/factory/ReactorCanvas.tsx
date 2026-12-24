import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Agent,
  Pipeline,
  PipelineContract,
  PipelineStage,
  PreviewSession,
  Task,
  VerificationGate,
} from '@/types';
import { cn } from '@/lib/utils';
import { CardEdgeRail, StreamKineticGlyph, inferKineticKind } from './StreamKineticGlyph';

interface ReactorCanvasProps {
  pipeline: Pipeline;
  agents: Agent[];
  gates: VerificationGate[];
  contract: PipelineContract | null;
  preview: PreviewSession | null;
  attentionCount: number;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onToggleRun: () => void;
  onApproveTask: (taskId: string) => void;
  onStartTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
  onOpenDelivery: () => void;
  onOpenGatesOrAttention: () => void;
  onRunMergeTrain: () => void;
  onOpenFlowGraph: () => void;
}

interface StreamPalette {
  hex: string;
  rgb: [number, number, number];
  brightHex: string;
  statusPill: string;
  badgeText: string;
  thickness: number;
  speed: number;
  particleCount: number;
  energized: boolean;
  dashed: boolean;
  steadyComplete: boolean;
}

interface RibbonGeometry {
  id: string;
  direction: 'in' | 'out';
  sx: number;
  sy: number;
  cp1x: number;
  cp1y: number;
  cp2x: number;
  cp2y: number;
  tx: number;
  ty: number;
  palette: StreamPalette;
}

interface DependencyArcGeometry {
  fromId: string;
  toId: string;
  x: number;
  y1: number;
  y2: number;
  rgb: [number, number, number];
}

interface WaveGroup {
  key: string;
  stageIndex: number;
  name: string;
  tasks: Task[];
}

function getTaskStreamPalette(task: Task, isWaitingOnDeps: boolean): StreamPalette {
  if (task.verificationStatus === 'healing') {
    return {
      hex: '#f43f5e',
      rgb: [244, 63, 94],
      brightHex: '#fda4af',
      statusPill: `HEAL ${task.healCount ?? 1}/${task.maxHealLoops ?? 3}`,
      badgeText: `H${task.healCount ?? 1}`,
      thickness: 14,
      speed: 0.44,
      particleCount: 5,
      energized: true,
      dashed: false,
      steadyComplete: false,
    };
  }

  switch (task.status) {
    case 'running':
      return {
        hex: '#10b981',
        rgb: [16, 185, 129],
        brightHex: '#6ee7b7',
        statusPill: task.verificationStatus === 'running' ? 'VERIFYING' : 'RUNNING',
        badgeText: 'LIVE',
        thickness: 15,
        speed: 0.4,
        particleCount: 5,
        energized: true,
        dashed: false,
        steadyComplete: false,
      };
    case 'completed':
      return {
        hex: '#10b981',
        rgb: [16, 185, 129],
        brightHex: '#6ee7b7',
        statusPill: task.verificationStatus === 'passed' ? 'VERIFIED' : task.verificationStatus === 'none' ? 'UNVERIFIED' : 'DONE',
        badgeText: 'OK',
        thickness: 7.5,
        speed: 0.12,
        particleCount: 1,
        energized: false,
        dashed: false,
        steadyComplete: true,
      };
    case 'awaiting_approval':
      return {
        hex: '#f59e0b',
        rgb: [245, 158, 11],
        brightHex: '#fcd34d',
        statusPill: 'APPROVAL',
        badgeText: 'GATE',
        thickness: 11,
        speed: 0.22,
        particleCount: 3,
        energized: true,
        dashed: false,
        steadyComplete: false,
      };
    case 'failed':
    case 'blocked':
    case 'rejected':
    case 'auth_required':
      return {
        hex: '#ef4444',
        rgb: [239, 68, 68],
        brightHex: '#fca5a5',
        statusPill: task.status === 'auth_required' ? 'RE-AUTH' : task.status.toUpperCase(),
        badgeText: 'ERR',
        thickness: 7,
        speed: 0,
        particleCount: 0,
        energized: false,
        dashed: false,
        steadyComplete: false,
      };
    case 'rate_limited':
      return {
        hex: '#f59e0b',
        rgb: [245, 158, 11],
        brightHex: '#fcd34d',
        statusPill: 'RATE HOLD',
        badgeText: 'HOLD',
        thickness: 5.5,
        speed: 0,
        particleCount: 0,
        energized: false,
        dashed: true,
        steadyComplete: false,
      };
    case 'skipped':
      return {
        hex: '#64748b',
        rgb: [100, 116, 139],
        brightHex: '#94a3b8',
        statusPill: 'SKIPPED',
        badgeText: 'SKIP',
        thickness: 2,
        speed: 0,
        particleCount: 0,
        energized: false,
        dashed: true,
        steadyComplete: false,
      };
    default:
      if (isWaitingOnDeps) {
        return {
          hex: '#52525b',
          rgb: [113, 113, 122],
          brightHex: '#a1a1aa',
          statusPill: 'WAITING',
          badgeText: 'WAIT',
          thickness: 2,
          speed: 0,
          particleCount: 0,
          energized: false,
          dashed: true,
          steadyComplete: false,
        };
      }
      return {
        hex: '#94a3b8',
        rgb: [148, 163, 184],
        brightHex: '#cbd5e1',
        statusPill: 'QUEUED',
        badgeText: 'NEXT',
        thickness: 3,
        speed: 0,
        particleCount: 0,
        energized: false,
        dashed: false,
        steadyComplete: false,
      };
  }
}

function evalCubicBezier(
  t: number,
  p0: number,
  p1: number,
  p2: number,
  p3: number,
): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

export function ReactorCanvas({
  pipeline,
  agents,
  gates,
  contract,
  preview,
  attentionCount,
  selectedTaskId,
  onSelectTask,
  onToggleRun,
  onApproveTask,
  onStartTask,
  onRetryTask,
  onOpenDelivery,
  onOpenGatesOrAttention,
  onRunMergeTrain,
  onOpenFlowGraph,
}: ReactorCanvasProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const coreRef = useRef<HTMLButtonElement | null>(null);
  const leftCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const leftListRef = useRef<HTMLDivElement | null>(null);
  const rightTopRef = useRef<HTMLDivElement | null>(null);
  const rightBottomRef = useRef<HTMLButtonElement | null>(null);

  const ribbonsRef = useRef<RibbonGeometry[]>([]);
  const depArcsRef = useRef<DependencyArcGeometry[]>([]);
  const focusIdRef = useRef<string | null>(null);
  const relatedIdsRef = useRef<Set<string>>(new Set());

  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const taskMap = useMemo(() => new Map(pipeline.tasks.map((t) => [t.id, t])), [pipeline.tasks]);

  const sortedStages = useMemo<PipelineStage[]>(
    () => [...pipeline.stages].sort((a, b) => a.sortOrder - b.sortOrder),
    [pipeline.stages],
  );

  // Build wave groups so parallel vs sequential tasks are immediately legible
  const waves = useMemo<WaveGroup[]>(() => {
    const byStage = new Map<number, WaveGroup>();
    sortedStages.forEach((st, idx) => {
      byStage.set(idx, {
        key: st.id,
        stageIndex: idx,
        name: st.name,
        tasks: [],
      });
    });

    const sortedTasks = [...pipeline.tasks].sort((a, b) => a.stage - b.stage);
    for (const task of sortedTasks) {
      let group = task.stageId
        ? Array.from(byStage.values()).find((g) => g.key === task.stageId)
        : undefined;
      if (!group) group = byStage.get(task.stage);
      if (!group) {
        group = {
          key: `wave-${task.stage}`,
          stageIndex: task.stage,
          name: `Wave ${task.stage + 1}`,
          tasks: [],
        };
        byStage.set(task.stage, group);
      }
      group.tasks.push(task);
    }

    return Array.from(byStage.values())
      .filter((g) => g.tasks.length > 0)
      .sort((a, b) => a.stageIndex - b.stageIndex);
  }, [pipeline.tasks, sortedStages]);

  const orderedTasks = useMemo(() => waves.flatMap((w) => w.tasks), [waves]);

  // Precompute unmet dependencies per task
  const unmetDepsByTask = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const task of pipeline.tasks) {
      const unmet = task.dependsOn
        .map((id) => taskMap.get(id))
        .filter((dep): dep is Task => dep !== undefined && dep.status !== 'completed' && dep.status !== 'skipped');
      map.set(task.id, unmet);
    }
    return map;
  }, [pipeline.tasks, taskMap]);

  // Focus task (hovered takes priority, else selected) for interactive upstream/downstream highlighting
  const focusTaskId = useMemo(() => {
    if (hoveredId && taskMap.has(hoveredId)) return hoveredId;
    if (selectedTaskId && taskMap.has(selectedTaskId)) return selectedTaskId;
    return null;
  }, [hoveredId, selectedTaskId, taskMap]);

  const { upstreamIds, downstreamIds } = useMemo(() => {
    const up = new Set<string>();
    const down = new Set<string>();
    if (!focusTaskId) return { upstreamIds: up, downstreamIds: down };

    const focusTask = taskMap.get(focusTaskId);
    if (focusTask) {
      for (const depId of focusTask.dependsOn) {
        if (taskMap.has(depId)) up.add(depId);
      }
    }
    for (const candidate of pipeline.tasks) {
      if (candidate.dependsOn.includes(focusTaskId)) {
        down.add(candidate.id);
      }
    }
    return { upstreamIds: up, downstreamIds: down };
  }, [focusTaskId, pipeline.tasks, taskMap]);

  useEffect(() => {
    focusIdRef.current = hoveredId ?? selectedTaskId;
    const rel = new Set<string>();
    if (focusTaskId) rel.add(focusTaskId);
    upstreamIds.forEach((id) => rel.add(id));
    downstreamIds.forEach((id) => rel.add(id));
    relatedIdsRef.current = rel;
  }, [hoveredId, selectedTaskId, focusTaskId, upstreamIds, downstreamIds]);

  // Honest live execution telemetry
  const metrics = useMemo(() => {
    const tasks = pipeline.tasks;
    const total = tasks.length;
    const completed = tasks.filter((t) => t.status === 'completed' || t.status === 'skipped').length;
    const verified = tasks.filter(
      (t) => t.status === 'completed' && t.verificationStatus === 'passed',
    ).length;
    const running = tasks.filter((t) => t.status === 'running').length;
    const healing = tasks.filter((t) => t.verificationStatus === 'healing').length;
    const failed = tasks.filter(
      (t) => t.status === 'failed' || t.status === 'blocked' || t.status === 'auth_required',
    ).length;
    const awaiting = tasks.filter((t) => t.status === 'awaiting_approval').length;
    const waitingOnDeps = tasks.filter(
      (t) => t.status === 'queued' && (unmetDepsByTask.get(t.id)?.length ?? 0) > 0,
    ).length;
    const readyQueued = tasks.filter(
      (t) => t.status === 'queued' && (unmetDepsByTask.get(t.id)?.length ?? 0) === 0,
    ).length;
    const merged = tasks.filter((t) => t.worktreeStatus === 'merged').length;
    const completionPct = total > 0 ? Math.round((completed / total) * 100) : 0;

    const convergedCount = Math.max(merged, completed);
    const deliveryPct = total > 0 ? Math.round((convergedCount / total) * 100) : 0;
    const checkedCount = tasks.filter(
      (t) =>
        t.verificationStatus === 'passed'
        || t.verificationStatus === 'failed'
        || t.verificationStatus === 'healing',
    ).length;
    const gatePassRatio =
      checkedCount > 0 ? Math.round((verified / checkedCount) * 100) : 0;
    const riskPct =
      total > 0
        ? Math.min(100, Math.round(((healing + failed + awaiting) / total) * 100))
        : 0;

    const spent = pipeline.totalCostUsd ?? 0;
    const cap = pipeline.budgetCapUsd ?? null;

    // Honest Core State: idle stays calm obsidian; ONLY glows strongly when live/healing/completed
    let coreState: 'idle' | 'running' | 'healing' | 'approval' | 'completed' = 'idle';
    if (healing > 0 || failed > 0) coreState = 'healing';
    else if (running > 0) coreState = 'running';
    else if (awaiting > 0) coreState = 'approval';
    else if (total > 0 && completed === total) coreState = 'completed';

    return {
      total,
      completed,
      verified,
      running,
      healing,
      failed,
      awaiting,
      waitingOnDeps,
      readyQueued,
      merged,
      convergedCount,
      checkedCount,
      completionPct,
      deliveryPct,
      gatePassRatio,
      riskPct,
      spent,
      cap,
      coreState,
    };
  }, [pipeline, unmetDepsByTask]);

  // Right outcome stream palettes — calm when idle, luminous ONLY when active/completed/alert!
  const rightTopPalette = useMemo<StreamPalette>(() => {
    const isLive = metrics.running > 0 || metrics.deliveryPct > 0 || preview?.state === 'running';
    const weight = Math.max(24, metrics.deliveryPct);
    return {
      hex: '#10b981',
      rgb: [16, 185, 129],
      brightHex: '#6ee7b7',
      statusPill: preview?.state === 'running' ? 'LIVE' : metrics.deliveryPct === 100 ? 'READY' : 'IDLE',
      badgeText: `${metrics.deliveryPct}%`,
      thickness: isLive ? 6 + (weight / 100) * 9 : 2.5,
      speed: metrics.running > 0 ? 0.28 : metrics.deliveryPct > 0 ? 0.14 : 0,
      particleCount: metrics.running > 0 ? 4 : metrics.deliveryPct > 0 ? 2 : 0,
      energized: metrics.running > 0 || preview?.state === 'running',
      dashed: !isLive,
      steadyComplete: metrics.deliveryPct === 100,
    };
  }, [metrics.deliveryPct, metrics.running, preview?.state]);

  const rightBottomPalette = useMemo<StreamPalette>(() => {
    const hasAlert = metrics.healing > 0 || metrics.failed > 0 || attentionCount > 0;
    const hasApproval = metrics.awaiting > 0 && !hasAlert;

    if (hasAlert) {
      return {
        hex: '#f43f5e',
        rgb: [244, 63, 94],
        brightHex: '#fda4af',
        statusPill: 'ALERT',
        badgeText: attentionCount > 0 ? `${attentionCount}!` : `${metrics.riskPct}%`,
        thickness: 12,
        speed: 0.38,
        particleCount: 5,
        energized: true,
        dashed: false,
        steadyComplete: false,
      };
    }

    if (hasApproval) {
      return {
        hex: '#f59e0b',
        rgb: [245, 158, 11],
        brightHex: '#fcd34d',
        statusPill: 'APPROVAL',
        badgeText: `${metrics.awaiting}`,
        thickness: 10,
        speed: 0.24,
        particleCount: 3,
        energized: true,
        dashed: false,
        steadyComplete: false,
      };
    }

    const isActive = metrics.running > 0 || metrics.completed > 0;
    return {
      hex: isActive ? '#10b981' : '#71717a',
      rgb: isActive ? [16, 185, 129] : [113, 113, 122],
      brightHex: isActive ? '#6ee7b7' : '#a1a1aa',
      statusPill: isActive ? 'ACTIVE' : 'STANDBY',
      badgeText: metrics.checkedCount === 0 ? `${gates.length}G` : `${metrics.gatePassRatio}%`,
      thickness: isActive ? 6.5 : 2.5,
      speed: metrics.running > 0 ? 0.22 : 0,
      particleCount: metrics.running > 0 ? 3 : 0,
      energized: metrics.running > 0,
      dashed: !isActive,
      steadyComplete: metrics.completed > 0 && metrics.running === 0,
    };
  }, [
    metrics.healing,
    metrics.failed,
    metrics.awaiting,
    metrics.riskPct,
    metrics.gatePassRatio,
    metrics.checkedCount,
    metrics.completed,
    metrics.running,
    gates.length,
    attentionCount,
  ]);

  // Recompute Bezier ribbon coordinates & interactive left-gutter dependency arcs
  const recomputeGeometry = useCallback(() => {
    const stage = stageRef.current;
    const core = coreRef.current;
    if (!stage || !core) return;

    const stageRect = stage.getBoundingClientRect();
    const coreRect = core.getBoundingClientRect();
    const coreCx = coreRect.left - stageRect.left + coreRect.width / 2;
    const coreCy = coreRect.top - stageRect.top + coreRect.height / 2;
    const coreR = coreRect.width / 2;

    const nextRibbons: RibbonGeometry[] = [];
    const cardBounds = new Map<string, { left: number; midY: number }>();

    const renderedLeft = orderedTasks
      .map((task) => ({ task, el: leftCardRefs.current.get(task.id) }))
      .filter((entry): entry is { task: Task; el: HTMLDivElement } => Boolean(entry.el));

    const totalLeft = renderedLeft.length;
    renderedLeft.forEach(({ task, el }, idx) => {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      if (leftListRef.current) {
        const listRect = leftListRef.current.getBoundingClientRect();
        if (rect.bottom < listRect.top + 4 || rect.top > listRect.bottom - 4) {
          return;
        }
      }

      const midY = rect.top - stageRect.top + rect.height / 2;
      cardBounds.set(task.id, { left: rect.left - stageRect.left, midY });

      const sx = rect.right - stageRect.left - 2;
      const sy = midY;
      const spread = totalLeft > 1 ? (idx / (totalLeft - 1) - 0.5) * 30 : 0;
      const tx = coreCx - coreR + 6;
      const ty = coreCy + spread;
      const dx = Math.max(48, tx - sx);

      const isWaiting = task.status === 'queued' && (unmetDepsByTask.get(task.id)?.length ?? 0) > 0;
      nextRibbons.push({
        id: task.id,
        direction: 'in',
        sx,
        sy,
        cp1x: sx + dx * 0.56,
        cp1y: sy,
        cp2x: tx - dx * 0.42,
        cp2y: ty,
        tx,
        ty,
        palette: getTaskStreamPalette(task, isWaiting),
      });
    });

    // Draw interactive dependency arcs along the left gutter when a task is hovered/selected
    const nextArcs: DependencyArcGeometry[] = [];
    if (focusTaskId) {
      const focusPos = cardBounds.get(focusTaskId);
      if (focusPos) {
        upstreamIds.forEach((upId) => {
          const upPos = cardBounds.get(upId);
          if (upPos) {
            nextArcs.push({
              fromId: upId,
              toId: focusTaskId,
              x: Math.min(upPos.left, focusPos.left),
              y1: upPos.midY,
              y2: focusPos.midY,
              rgb: [56, 189, 248], // Sky blue: upstream prerequisite
            });
          }
        });
        downstreamIds.forEach((downId) => {
          const downPos = cardBounds.get(downId);
          if (downPos) {
            nextArcs.push({
              fromId: focusTaskId,
              toId: downId,
              x: Math.min(downPos.left, focusPos.left),
              y1: focusPos.midY,
              y2: downPos.midY,
              rgb: [245, 158, 11], // Amber: next dependent task
            });
          }
        });
      }
    }
    depArcsRef.current = nextArcs;

    // Central core -> Top-Right Delivery
    if (rightTopRef.current) {
      const rect = rightTopRef.current.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const sx = coreCx + coreR - 6;
        const sy = coreCy - 10;
        const tx = rect.left - stageRect.left + 2;
        const ty = rect.top - stageRect.top + rect.height / 2;
        const dx = Math.max(48, tx - sx);

        nextRibbons.push({
          id: 'outcome-delivery',
          direction: 'out',
          sx,
          sy,
          cp1x: sx + dx * 0.44,
          cp1y: sy,
          cp2x: tx - dx * 0.52,
          cp2y: ty,
          tx,
          ty,
          palette: rightTopPalette,
        });
      }
    }

    // Central core -> Bottom-Right Quality/Attention
    if (rightBottomRef.current) {
      const rect = rightBottomRef.current.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const sx = coreCx + coreR - 6;
        const sy = coreCy + 10;
        const tx = rect.left - stageRect.left + 2;
        const ty = rect.top - stageRect.top + rect.height / 2;
        const dx = Math.max(48, tx - sx);

        nextRibbons.push({
          id: 'outcome-quality',
          direction: 'out',
          sx,
          sy,
          cp1x: sx + dx * 0.44,
          cp1y: sy,
          cp2x: tx - dx * 0.52,
          cp2y: ty,
          tx,
          ty,
          palette: rightBottomPalette,
        });
      }
    }

    ribbonsRef.current = nextRibbons;

    const canvas = canvasRef.current;
    if (canvas) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(stageRect.width));
      const h = Math.max(1, Math.round(stageRect.height));
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
    }
  }, [orderedTasks, unmetDepsByTask, focusTaskId, upstreamIds, downstreamIds, rightTopPalette, rightBottomPalette]);

  useEffect(() => {
    recomputeGeometry();
    const rafInit = requestAnimationFrame(recomputeGeometry);

    const stage = stageRef.current;
    const listEl = leftListRef.current;
    const ro =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => recomputeGeometry()) : null;

    if (ro && stage) ro.observe(stage);
    window.addEventListener('resize', recomputeGeometry);
    if (listEl) listEl.addEventListener('scroll', recomputeGeometry, { passive: true });

    return () => {
      cancelAnimationFrame(rafInit);
      ro?.disconnect();
      window.removeEventListener('resize', recomputeGeometry);
      if (listEl) listEl.removeEventListener('scroll', recomputeGeometry);
    };
  }, [recomputeGeometry]);

  // 60fps Canvas Loop: Honest live ribbons + glowing particles ONLY on active/completed/hovered paths + dependency arcs!
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let frameId = 0;
    const startTime = performance.now();

    const drawFrame = (now: number) => {
      const elapsed = reducedMotion ? 0 : (now - startTime) / 1000;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = canvas.width / dpr;
      const height = canvas.height / dpr;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const ribbons = ribbonsRef.current;
      const activeFocus = focusIdRef.current;
      const related = relatedIdsRef.current;

      // 1. Draw main convergence Bezier ribbons (Task -> Core -> Outcomes)
      for (let i = 0; i < ribbons.length; i++) {
        const r = ribbons[i]!;
        const [cr, cg, cb] = r.palette.rgb;
        const isPrimaryFocus = activeFocus === r.id;
        const isRelated = related.has(r.id);
        const isDimmed = activeFocus !== null && !isPrimaryFocus && !isRelated;
        const focusBoost = isPrimaryFocus ? 1.55 : isRelated ? 1.15 : isDimmed ? 0.3 : 1;
        const isLive = r.palette.energized || r.palette.steadyComplete;

        const tracePath = () => {
          ctx.beginPath();
          ctx.moveTo(r.sx, r.sy);
          ctx.bezierCurveTo(r.cp1x, r.cp1y, r.cp2x, r.cp2y, r.tx, r.ty);
        };

        if (isLive || isPrimaryFocus) {
          // Outer soft neon bloom (ONLY when running, healing, completed, or hovered!)
          ctx.save();
          tracePath();
          ctx.lineCap = 'round';
          ctx.lineWidth = Math.max(8, r.palette.thickness * 2.2);
          ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${(isLive ? 0.13 : 0.08) * focusBoost})`;
          ctx.shadowColor = `rgba(${cr}, ${cg}, ${cb}, 0.45)`;
          ctx.shadowBlur = 22;
          ctx.stroke();
          ctx.restore();

          // Translucent ribbon body
          const grad = ctx.createLinearGradient(r.sx, r.sy, r.tx, r.ty);
          grad.addColorStop(0, `rgba(${cr}, ${cg}, ${cb}, ${(isLive ? 0.32 : 0.16) * focusBoost})`);
          grad.addColorStop(0.55, `rgba(${cr}, ${cg}, ${cb}, ${(isLive ? 0.56 : 0.28) * focusBoost})`);
          grad.addColorStop(1, `rgba(${cr}, ${cg}, ${cb}, ${(isLive ? 0.38 : 0.18) * focusBoost})`);

          ctx.save();
          tracePath();
          ctx.lineCap = 'round';
          ctx.lineWidth = Math.max(4, r.palette.thickness);
          ctx.strokeStyle = grad;
          ctx.stroke();
          ctx.restore();
        }

        // Crisp core line (dashed when waiting on dependencies or idle)
        ctx.save();
        tracePath();
        ctx.lineCap = 'round';
        if (r.palette.dashed && !isPrimaryFocus) {
          ctx.setLineDash([4, 6]);
        }
        ctx.lineWidth = isLive ? Math.max(1.5, r.palette.thickness * 0.16) : isPrimaryFocus ? 2 : 1.25;
        ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${(isLive ? 0.85 : isPrimaryFocus ? 0.72 : 0.28) * focusBoost})`;
        ctx.stroke();
        ctx.restore();

        // Flowing plasma orbs — STRICTLY for actively running / healing / approval / completed streams (zero fake orbs on idle!)
        const orbCount = r.palette.particleCount;
        if (orbCount > 0 && r.palette.speed > 0) {
          for (let p = 0; p < orbCount; p++) {
            const phase = p / orbCount + i * 0.17;
            const t = (elapsed * r.palette.speed + phase) % 1;
            const px = evalCubicBezier(t, r.sx, r.cp1x, r.cp2x, r.tx);
            const py = evalCubicBezier(t, r.sy, r.cp1y, r.cp2y, r.ty);

            const edgeFade = Math.sin(t * Math.PI);
            const orbAlpha = edgeFade * 0.95 * focusBoost;
            const glowR = r.palette.energized ? 10.5 : 7;

            const orbGrad = ctx.createRadialGradient(px, py, 0, px, py, glowR);
            orbGrad.addColorStop(0, `rgba(255, 255, 255, ${orbAlpha})`);
            orbGrad.addColorStop(0.3, `rgba(${cr}, ${cg}, ${cb}, ${orbAlpha * 0.88})`);
            orbGrad.addColorStop(1, `rgba(${cr}, ${cg}, ${cb}, 0)`);

            ctx.fillStyle = orbGrad;
            ctx.beginPath();
            ctx.arc(px, py, glowR, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // 2. Draw interactive left-gutter Dependency Arcs (Upstream -> Focused -> Downstream)
      const arcs = depArcsRef.current;
      for (let i = 0; i < arcs.length; i++) {
        const arc = arcs[i]!;
        const [ar, ag, ab] = arc.rgb;
        const bulge = Math.min(26, Math.max(14, Math.abs(arc.y2 - arc.y1) * 0.16));
        const ctrlX = Math.max(4, arc.x - bulge);

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(arc.x - 1, arc.y1);
        ctx.bezierCurveTo(ctrlX, arc.y1, ctrlX, arc.y2, arc.x - 1, arc.y2);
        ctx.strokeStyle = `rgba(${ar}, ${ag}, ${ab}, 0.78)`;
        ctx.lineWidth = 1.75;
        ctx.shadowColor = `rgba(${ar}, ${ag}, ${ab}, 0.65)`;
        ctx.shadowBlur = 10;
        ctx.stroke();

        // Small directional endpoint node
        ctx.fillStyle = `rgba(${ar}, ${ag}, ${ab}, 0.95)`;
        ctx.beginPath();
        ctx.arc(arc.x - 1, arc.y2, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      ctx.restore();

      if (!reducedMotion) {
        frameId = requestAnimationFrame(drawFrame);
      }
    };

    frameId = requestAnimationFrame(drawFrame);
    return () => cancelAnimationFrame(frameId);
  }, []);

  const coreVisuals = {
    idle: {
      halo: 'rgba(148, 163, 184, 0.1)',
      ring: 'rgba(255, 255, 255, 0.16)',
      badgeBg: 'border-white/12 bg-white/[0.04] text-zinc-400',
      badgeLabel: 'IDLE · 0 RUNNING',
      ctaText: 'Run Factory',
      ctaClass: 'bg-emerald-400 text-black hover:bg-emerald-300 shadow-[0_0_20px_rgba(16,185,129,0.3)]',
    },
    running: {
      halo: 'rgba(16, 185, 129, 0.34)',
      ring: 'rgba(16, 185, 129, 0.68)',
      badgeBg: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
      badgeLabel:
        metrics.running > 1
          ? `LIVE · ${metrics.running} IN PARALLEL`
          : 'LIVE · 1 RUNNING',
      ctaText: 'Pause Core',
      ctaClass: 'border border-white/15 bg-white/[0.06] text-zinc-200 hover:bg-white/[0.12]',
    },
    healing: {
      halo: 'rgba(244, 63, 94, 0.34)',
      ring: 'rgba(244, 63, 94, 0.68)',
      badgeBg: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
      badgeLabel:
        metrics.healing > 0
          ? `SELF-HEALING (${metrics.healing})`
          : `${metrics.failed} FAILED`,
      ctaText: pipeline.status === 'running' ? 'Pause Core' : 'Resume Core',
      ctaClass: 'border border-rose-400/40 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25',
    },
    approval: {
      halo: 'rgba(245, 158, 11, 0.28)',
      ring: 'rgba(245, 158, 11, 0.6)',
      badgeBg: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
      badgeLabel: `${metrics.awaiting} NEEDS APPROVAL`,
      ctaText: 'Review Gate',
      ctaClass: 'bg-amber-400 text-black hover:bg-amber-300',
    },
    completed: {
      halo: 'rgba(16, 185, 129, 0.25)',
      ring: 'rgba(16, 185, 129, 0.58)',
      badgeBg: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300',
      badgeLabel: 'COMPLETED',
      ctaText: 'Re-run',
      ctaClass: 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20',
    },
  }[metrics.coreState];

  const branchLabel = pipeline.integrationBranch || `pipeline/${pipeline.id.slice(0, 8)}`;
  const autonomyLabel = (pipeline.autonomyMode ?? 'supervised').replace('_', ' ');

  return (
    <div className="reactor-void relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-5 pt-3 pb-20 sm:px-8">
      <div
        ref={stageRef}
        className="relative mx-auto flex h-full w-full max-w-[1400px] items-center justify-between gap-6 pl-4"
      >
        {/* 60fps Energy Ribbons + Left-Gutter Dependency Arcs Canvas */}
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 h-full w-full"
        />

        {/* ─── LEFT ZONE: EXECUTION WAVES & TASKS (CLEAR TASK VS AGENT + PARALLELISM + DEPS) ─── */}
        <div className="relative z-10 flex max-h-full w-[332px] shrink-0 flex-col xl:w-[368px]">
          {/* Clear Live Status Strip */}
          <div className="mb-2.5 flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-2">
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  metrics.running > 0
                    ? 'bg-emerald-400 shadow-[0_0_8px_#10b981]'
                    : metrics.healing > 0
                      ? 'bg-rose-400 shadow-[0_0_8px_#f43f5e]'
                      : 'bg-zinc-600',
                )}
              />
              <span className="font-mono text-[10px] font-semibold tracking-[0.14em] text-zinc-300 uppercase">
                Tasks ({metrics.total})
              </span>
              <span className="font-mono text-[10px] text-zinc-500 tabular-nums">
                {metrics.running > 0 ? (
                  <span className="text-emerald-400">{metrics.running} running</span>
                ) : (
                  '0 running'
                )}
                {' · '}
                {metrics.completed} done
                {metrics.waitingOnDeps > 0 ? ` · ${metrics.waitingOnDeps} waiting` : ''}
              </span>
            </div>

            <button
              className="cursor-pointer rounded-full border border-white/[0.08] bg-[#08090d] px-2.5 py-0.5 font-mono text-[9.5px] text-zinc-400 transition hover:border-white/[0.22] hover:text-zinc-200"
              onClick={onOpenFlowGraph}
              title="Switch task layout to left-to-right stage DAG"
              type="button"
            >
              DAG View
            </button>
          </div>

          <div
            ref={leftListRef}
            className="flex max-h-[calc(100vh-248px)] flex-col gap-3 overflow-y-auto pr-1 pl-2"
          >
            {waves.map((wave) => {
              const isParallelWave = wave.tasks.length > 1;
              const waveRunning = wave.tasks.filter((t) => t.status === 'running').length;

              return (
                <div key={wave.key} className="space-y-1.5">
                  {/* Wave Header: Explicitly shows Sequential vs Parallel execution */}
                  <div className="flex items-center justify-between px-1">
                    <span className="font-mono text-[9.5px] font-medium tracking-[0.12em] text-zinc-500 uppercase">
                      Wave {wave.stageIndex + 1} · {wave.name}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {waveRunning > 0 && (
                        <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[8.5px] font-semibold text-emerald-300 uppercase">
                          {waveRunning} active
                        </span>
                      )}
                      {isParallelWave && (
                        <span className="rounded-full border border-sky-500/25 bg-sky-500/[0.08] px-1.5 py-0.5 font-mono text-[8.5px] font-medium text-sky-300 uppercase">
                          Parallel ({wave.tasks.length})
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2">
                    {wave.tasks.map((task) => {
                      const agent = agentMap.get(task.agentId);
                      const unmetDeps = unmetDepsByTask.get(task.id) ?? [];
                      const isWaitingOnDeps = task.status === 'queued' && unmetDeps.length > 0;
                      const palette = getTaskStreamPalette(task, isWaitingOnDeps);

                      const isSelected = selectedTaskId === task.id;
                      const isHovered = hoveredId === task.id;
                      const isUpstream = upstreamIds.has(task.id);
                      const isDownstream = downstreamIds.has(task.id);
                      const isDimmed =
                        focusTaskId !== null &&
                        focusTaskId !== task.id &&
                        !isUpstream &&
                        !isDownstream;

                      const modelShort = task.model.includes(':')
                        ? task.model.split(':')[1]
                        : task.model;
                      const kineticKind = inferKineticKind({
                        name: task.name,
                        agentId: task.agentId,
                        ownedPaths: task.ownedPaths,
                        status: task.status,
                        verificationStatus: task.verificationStatus,
                      });

                      // Clear dependency description line
                      const depNames = task.dependsOn
                        .map((id) => taskMap.get(id)?.name)
                        .filter((n): n is string => Boolean(n));

                      let depSummary = 'Entry task · starts first';
                      if (task.status === 'running') {
                        depSummary = `Running now · ${task.duration ?? 'streaming live'}`;
                      } else if (task.status === 'completed') {
                        depSummary = `Done${task.duration ? ` · ${task.duration}` : ''}${task.costUsd ? ` · $${task.costUsd.toFixed(3)}` : ''}`;
                      } else if (depNames.length === 1) {
                        depSummary = isWaitingOnDeps
                          ? `Waits for: ${depNames[0]}`
                          : `After: ${depNames[0]} (ready)`;
                      } else if (depNames.length > 1) {
                        depSummary = isWaitingOnDeps
                          ? `Waits for ${unmetDeps.length}/${depNames.length} tasks`
                          : `After ${depNames.length} tasks (ready)`;
                      }

                      const borderColor = isSelected
                        ? 'rgba(245, 158, 11, 0.72)'
                        : isHovered
                          ? `rgba(${palette.rgb.join(',')}, 0.65)`
                          : isUpstream
                            ? 'rgba(56, 189, 248, 0.65)'
                            : isDownstream
                              ? 'rgba(245, 158, 11, 0.6)'
                              : palette.energized
                                ? `rgba(${palette.rgb.join(',')}, 0.48)`
                                : palette.steadyComplete
                                  ? 'rgba(16, 185, 129, 0.28)'
                                  : 'rgba(255, 255, 255, 0.08)';

                      return (
                        <div
                          key={task.id}
                          ref={(el) => {
                            if (el) leftCardRefs.current.set(task.id, el);
                            else leftCardRefs.current.delete(task.id);
                          }}
                          className={cn(
                            'reactor-card group relative flex items-center gap-3 overflow-hidden rounded-xl py-2.5 pr-3 pl-4 text-left transition',
                            isDimmed && 'opacity-45',
                          )}
                          onMouseEnter={() => setHoveredId(task.id)}
                          onMouseLeave={() => setHoveredId((cur) => (cur === task.id ? null : cur))}
                          style={{ borderColor }}
                        >
                          <CardEdgeRail
                            energized={palette.energized}
                            rgb={
                              isUpstream
                                ? [56, 189, 248]
                                : isDownstream
                                  ? [245, 158, 11]
                                  : palette.rgb
                            }
                            steady={!palette.energized}
                          />

                          <button
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left focus:outline-none"
                            onClick={() => onSelectTask(task.id)}
                            type="button"
                          >
                            {/* Type-specific glyph — ONLY animates when task is LIVE or hovered! */}
                            <div
                              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
                              style={{
                                backgroundColor: `rgba(${palette.rgb.join(',')}, ${palette.energized ? 0.14 : 0.06})`,
                                borderColor: `rgba(${palette.rgb.join(',')}, ${palette.energized ? 0.36 : 0.18})`,
                              }}
                            >
                              <StreamKineticGlyph
                                animated={palette.energized || isHovered}
                                color={palette.brightHex}
                                energized={palette.energized}
                                kind={kineticKind}
                              />
                            </div>

                            {/* Crystal-clear 3-Line Task / Agent / Dependency Hierarchy */}
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="font-ui truncate text-[12.5px] font-semibold text-zinc-100">
                                  {task.name}
                                </span>
                                {isUpstream && (
                                  <span className="shrink-0 rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[8.5px] font-semibold text-sky-300 uppercase">
                                    Upstream
                                  </span>
                                )}
                                {isDownstream && (
                                  <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[8.5px] font-semibold text-amber-300 uppercase">
                                    Next
                                  </span>
                                )}
                              </div>

                              <div className="mt-0.5 truncate font-mono text-[10.5px] text-zinc-400">
                                <span className="text-zinc-500">Agent:</span>{' '}
                                <span className="text-zinc-200">{agent?.name ?? task.agentId}</span>
                                <span className="mx-1 text-zinc-600">·</span>
                                <span className="text-zinc-400">{modelShort}</span>
                              </div>

                              <div
                                className="mt-0.5 truncate font-mono text-[10px] tabular-nums"
                                style={{
                                  color: palette.energized || palette.steadyComplete
                                    ? palette.brightHex
                                    : '#71717a',
                                }}
                              >
                                {depSummary}
                              </div>
                            </div>
                          </button>

                          {/* Right Explicit Status Pill (or Quick Action on Hover) */}
                          <div className="shrink-0">
                            {task.status === 'awaiting_approval' ? (
                              <button
                                className="cursor-pointer rounded-full border border-amber-400/50 bg-amber-500/20 px-2.5 py-1 font-mono text-[9.5px] font-semibold text-amber-200 transition hover:bg-amber-400 hover:text-black"
                                onClick={() => onApproveTask(task.id)}
                                type="button"
                              >
                                Approve
                              </button>
                            ) : task.status === 'queued' && !isWaitingOnDeps && isHovered ? (
                              <button
                                className="cursor-pointer rounded-full border border-emerald-400/55 bg-emerald-500/20 px-2.5 py-1 font-mono text-[9.5px] font-semibold text-emerald-200 transition hover:bg-emerald-400 hover:text-black"
                                onClick={() => onStartTask(task.id)}
                                title="Start this task now"
                                type="button"
                              >
                                Run
                              </button>
                            ) : (task.status === 'failed' || task.status === 'blocked') && isHovered ? (
                              <button
                                className="cursor-pointer rounded-full border border-rose-400/55 bg-rose-500/20 px-2.5 py-1 font-mono text-[9.5px] font-semibold text-rose-200 transition hover:bg-rose-400 hover:text-black"
                                onClick={() => onRetryTask(task.id)}
                                title="Retry task"
                                type="button"
                              >
                                Retry
                              </button>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[9px] font-semibold tracking-wide uppercase tabular-nums"
                                style={{
                                  backgroundColor: `rgba(${palette.rgb.join(',')}, ${palette.energized ? 0.16 : 0.08})`,
                                  borderColor: `rgba(${palette.rgb.join(',')}, ${palette.energized ? 0.45 : 0.22})`,
                                  color: palette.brightHex,
                                }}
                              >
                                {palette.energized && (
                                  <span
                                    className="h-1.5 w-1.5 animate-pulse rounded-full"
                                    style={{ backgroundColor: palette.hex }}
                                  />
                                )}
                                {palette.statusPill}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* ─── CENTER ZONE: HONEST FACTORY CORE + AXIS HAIRLINES ─── */}
        <div className="relative z-10 flex flex-1 flex-col items-center justify-center">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-1/2 hidden w-[56%] -translate-y-1/2 items-center justify-end border-t border-white/[0.07] lg:flex"
          >
            <span className="-mt-6 pr-2 font-mono text-[10px] tracking-wide text-zinc-500 capitalize">
              {autonomyLabel} · Mode
            </span>
          </div>

          {/* Top Axis: Budget Cap & Spec */}
          <div className="mb-3 flex flex-col items-center">
            <span className="font-mono text-[11px] font-medium text-zinc-400 tabular-nums">
              {metrics.cap ? `$${metrics.cap.toFixed(2)} Budget Cap` : 'Open Budget'}
              {contract?.status === 'frozen' ? ` · SPEC v${contract.version}` : ''}
            </span>
            <div className="mt-2 flex flex-col items-center">
              <div className="h-12 w-px bg-gradient-to-b from-white/5 via-white/15 to-white/25" />
              <svg
                aria-hidden="true"
                className="-mt-1 h-2.5 w-2.5 text-zinc-500"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                viewBox="0 0 12 12"
              >
                <path d="M2 8l4-4 4 4" />
              </svg>
            </div>
          </div>

          {/* Central Circular Factory Core */}
          <div className="relative flex items-center justify-center">
            <div
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute -inset-10 rounded-full blur-3xl transition-all duration-700',
                (metrics.coreState === 'running' || metrics.coreState === 'healing') &&
                  'animate-reactor-breathe',
              )}
              style={{
                background: `radial-gradient(circle, ${coreVisuals.halo} 0%, transparent 72%)`,
              }}
            />

            <button
              ref={coreRef}
              aria-label={
                metrics.coreState === 'approval'
                  ? `Review pending approvals for ${pipeline.name}`
                  : pipeline.status === 'running'
                    ? `Pause ${pipeline.name} factory`
                    : `Run ${pipeline.name} factory`
              }
              className="reactor-core group relative flex h-[222px] w-[222px] cursor-pointer flex-col items-center justify-center rounded-full px-5 text-center transition-transform duration-300 hover:scale-[1.02] focus:outline-none xl:h-[242px] xl:w-[242px]"
              onClick={metrics.coreState === 'approval' ? onOpenGatesOrAttention : onToggleRun}
              style={{
                boxShadow: `0 0 0 1px ${coreVisuals.ring}, 0 0 40px ${coreVisuals.halo}, inset 0 0 28px rgba(0, 0, 0, 0.88)`,
              }}
              type="button"
            >
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-[10px] rounded-full border border-white/[0.07] transition group-hover:border-white/[0.18]"
              />

              {/* Explicit Live vs Idle State Pill */}
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[9px] font-semibold tracking-wider uppercase',
                  coreVisuals.badgeBg,
                )}
              >
                {metrics.coreState === 'running' && (
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                )}
                {coreVisuals.badgeLabel}
              </span>

              <span className="font-display mt-2 text-[40px] leading-none font-bold tracking-tight text-white tabular-nums">
                {metrics.completionPct}%
              </span>

              <span className="mt-1.5 max-w-[168px] truncate font-mono text-[10.5px] text-zinc-400 tabular-nums">
                {metrics.completed}/{metrics.total} tasks · ${metrics.spent.toFixed(2)}
              </span>

              {/* Unmistakable Run / Pause Action Cue */}
              <span
                className={cn(
                  'mt-3 rounded-full px-3.5 py-1 font-ui text-[11px] font-semibold transition',
                  coreVisuals.ctaClass,
                )}
              >
                {coreVisuals.ctaText}
              </span>
            </button>
          </div>

          {/* Bottom Axis: Integration Branch & Gates */}
          <div className="mt-3 flex flex-col items-center">
            <div className="mb-2 flex flex-col items-center">
              <svg
                aria-hidden="true"
                className="-mb-1 h-2.5 w-2.5 text-zinc-500"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                viewBox="0 0 12 12"
              >
                <path d="M2 4l4 4 4-4" />
              </svg>
              <div className="h-12 w-px bg-gradient-to-b from-white/25 via-white/15 to-white/5" />
            </div>
            <span className="font-mono text-[11px] font-medium text-zinc-400 tabular-nums">
              {branchLabel} · {gates.length} {gates.length === 1 ? 'Gate' : 'Gates'}
            </span>
          </div>
        </div>

        {/* ─── RIGHT ZONE: CONVERGENCE OUTCOME TARGETS ─── */}
        <div className="relative z-10 flex w-[290px] shrink-0 flex-col justify-center gap-14 xl:w-[324px]">
          {/* Top-Right Outcome: Auto-Merge & Delivery */}
          <div
            ref={rightTopRef}
            className="reactor-card group relative flex items-center justify-between gap-3 overflow-hidden rounded-xl py-4 pr-4 pl-4 text-left transition"
            onMouseEnter={() => setHoveredId('outcome-delivery')}
            onMouseLeave={() => setHoveredId((cur) => (cur === 'outcome-delivery' ? null : cur))}
            style={{
              borderColor:
                hoveredId === 'outcome-delivery'
                  ? 'rgba(16, 185, 129, 0.55)'
                  : rightTopPalette.energized || metrics.deliveryPct > 0
                    ? 'rgba(16, 185, 129, 0.28)'
                    : 'rgba(255, 255, 255, 0.08)',
            }}
          >
            <CardEdgeRail
              energized={rightTopPalette.energized}
              rgb={[16, 185, 129]}
              steady={!rightTopPalette.energized}
            />

            <button
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left focus:outline-none"
              onClick={onOpenDelivery}
              type="button"
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-emerald-500/25 bg-emerald-500/[0.08]">
                <StreamKineticGlyph
                  animated={rightTopPalette.energized || hoveredId === 'outcome-delivery'}
                  color="#6ee7b7"
                  energized={rightTopPalette.energized}
                  kind="release"
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-ui text-[13px] font-semibold text-zinc-100">
                  Auto-Merge &amp; Delivery
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] font-medium text-emerald-400/90 tabular-nums">
                  {metrics.merged}/{metrics.total} merged · {metrics.completed} done
                </div>
                <div className="mt-0.5 truncate text-[10.5px] text-zinc-500">
                  {preview?.state === 'running'
                    ? `Preview live · ${preview.url}`
                    : 'Click to open PR & live preview'}
                </div>
              </div>
            </button>

            <button
              className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full border border-emerald-500/30 bg-emerald-500/10 font-mono text-[11px] font-semibold text-emerald-300 tabular-nums transition hover:bg-emerald-500/20"
              onClick={hoveredId === 'outcome-delivery' && metrics.completed > 0 ? onRunMergeTrain : onOpenDelivery}
              title={hoveredId === 'outcome-delivery' && metrics.completed > 0 ? 'Run Auto-Merge Train' : 'Open Delivery'}
              type="button"
            >
              {hoveredId === 'outcome-delivery' && metrics.completed > 0 ? 'MRG' : `${metrics.deliveryPct}%`}
            </button>
          </div>

          {/* Bottom-Right Outcome: Quality Gates & Attention */}
          <button
            ref={rightBottomRef}
            className="reactor-card group relative flex cursor-pointer items-center justify-between gap-3 overflow-hidden rounded-xl py-4 pr-4 pl-4 text-left transition focus:outline-none"
            onClick={onOpenGatesOrAttention}
            onMouseEnter={() => setHoveredId('outcome-quality')}
            onMouseLeave={() => setHoveredId((cur) => (cur === 'outcome-quality' ? null : cur))}
            style={{
              borderColor:
                hoveredId === 'outcome-quality'
                  ? `rgba(${rightBottomPalette.rgb.join(',')}, 0.55)`
                  : rightBottomPalette.energized
                    ? `rgba(${rightBottomPalette.rgb.join(',')}, 0.36)`
                    : 'rgba(255, 255, 255, 0.08)',
            }}
            type="button"
          >
            <CardEdgeRail
              energized={rightBottomPalette.energized}
              rgb={rightBottomPalette.rgb}
              steady={!rightBottomPalette.energized}
            />

            <div className="flex min-w-0 flex-1 items-center gap-3">
              <div
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
                style={{
                  backgroundColor: `rgba(${rightBottomPalette.rgb.join(',')}, 0.08)`,
                  borderColor: `rgba(${rightBottomPalette.rgb.join(',')}, 0.25)`,
                }}
              >
                <StreamKineticGlyph
                  animated={rightBottomPalette.energized || hoveredId === 'outcome-quality'}
                  color={rightBottomPalette.brightHex}
                  energized={rightBottomPalette.energized}
                  kind={metrics.healing > 0 || metrics.failed > 0 || attentionCount > 0 ? 'healer' : 'qa'}
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-ui text-[13px] font-semibold text-zinc-100">
                  {attentionCount > 0 ? 'Attention & Decisions' : 'Verification & Gates'}
                </div>
                <div
                  className="mt-0.5 truncate font-mono text-[11px] font-medium tabular-nums"
                  style={{ color: rightBottomPalette.brightHex }}
                >
                  {attentionCount > 0
                    ? `${attentionCount} needs human · ${metrics.healing} healing`
                    : metrics.healing > 0
                      ? `${metrics.healing} self-healing · ${gates.length} ${gates.length === 1 ? 'gate' : 'gates'}`
                      : `${metrics.verified}/${metrics.total} verified · ${gates.length} ${gates.length === 1 ? 'gate' : 'gates'}`}
                </div>
                <div className="mt-0.5 truncate text-[10.5px] text-zinc-500">
                  {contract?.status === 'frozen'
                    ? `SPEC v${contract.version} frozen · click to edit`
                    : 'SPEC draft · click to configure gates'}
                </div>
              </div>
            </div>

            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border font-mono text-[11px] font-semibold tabular-nums"
              style={{
                backgroundColor: `rgba(${rightBottomPalette.rgb.join(',')}, 0.1)`,
                borderColor: `rgba(${rightBottomPalette.rgb.join(',')}, 0.3)`,
                color: rightBottomPalette.brightHex,
              }}
            >
              {rightBottomPalette.badgeText}
            </div>
          </button>
        </div>
      </div>
    </div>
  );
}
