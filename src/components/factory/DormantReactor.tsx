import { useEffect, useRef } from 'react';
import { CardEdgeRail, StreamKineticGlyph, type KineticKind } from './StreamKineticGlyph';

interface DormantReactorProps {
  onLaunchNew: (blueprintId?: string) => void;
  onAttachExisting: () => void;
}

interface PreviewStream {
  title: string;
  metric: string;
  sub: string;
  kind: KineticKind;
  rgb: [number, number, number];
  bright: string;
  blueprintId: string;
}

const PREVIEW_STREAMS: PreviewStream[] = [
  {
    title: 'Full-Stack SaaS Factory',
    metric: 'Spec + API + UI + QA Gates',
    sub: 'Parallel agents · isolated worktrees',
    kind: 'frontend',
    rgb: [16, 185, 129],
    bright: '#6ee7b7',
    blueprintId: 'bp_fullstack_saas',
  },
  {
    title: 'Backend API Microservice',
    metric: 'Schema + Routes + Vitest',
    sub: 'Deterministic self-healing loops',
    kind: 'backend',
    rgb: [244, 63, 94],
    bright: '#fda4af',
    blueprintId: 'bp_api_service',
  },
  {
    title: 'CLI & Developer Tooling',
    metric: 'Parser + Build + E2E Gate',
    sub: 'Model escalation on thrash',
    kind: 'cli',
    rgb: [245, 158, 11],
    bright: '#fcd34d',
    blueprintId: 'bp_cli_tool',
  },
  {
    title: 'Attach Existing Repository',
    metric: 'Inspect Repo + Feature DAG',
    sub: 'Safe branches · auto-merge train',
    kind: 'architect',
    rgb: [56, 189, 248],
    bright: '#7dd3fc',
    blueprintId: 'bp_existing_repo',
  },
];

function evalCubic(t: number, p0: number, p1: number, p2: number, p3: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

export function DormantReactor({ onLaunchNew, onAttachExisting }: DormantReactorProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const coreRef = useRef<HTMLDivElement | null>(null);
  const leftRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const rightTopRef = useRef<HTMLDivElement | null>(null);
  const rightBottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let rafId = 0;
    const start = performance.now();

    interface CachedPath {
      sx: number;
      sy: number;
      cp1x: number;
      cp1y: number;
      cp2x: number;
      cp2y: number;
      tx: number;
      ty: number;
      rgb: [number, number, number];
      thickness: number;
      speed: number;
    }

    let cachedPaths: CachedPath[] = [];
    let stageWidth = 1;
    let stageHeight = 1;

    const recomputeLayout = () => {
      const stageRect = stage.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      stageWidth = Math.max(1, stageRect.width);
      stageHeight = Math.max(1, stageRect.height);
      const targetW = Math.max(1, Math.round(stageWidth * dpr));
      const targetH = Math.max(1, Math.round(stageHeight * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const nextPaths: CachedPath[] = [];
      const coreEl = coreRef.current;
      if (coreEl) {
        const coreRect = coreEl.getBoundingClientRect();
        const cx = coreRect.left - stageRect.left + coreRect.width / 2;
        const cy = coreRect.top - stageRect.top + coreRect.height / 2;
        const cr = coreRect.width / 2;

        leftRefs.current.forEach((el, idx) => {
          if (!el) return;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return;
          const sx = r.right - stageRect.left - 2;
          const sy = r.top - stageRect.top + r.height / 2;
          const tx = cx - cr + 6;
          const ty = cy + (idx - 1.5) * 9;
          const dx = Math.max(48, tx - sx);
          nextPaths.push({
            sx,
            sy,
            cp1x: sx + dx * 0.56,
            cp1y: sy,
            cp2x: tx - dx * 0.42,
            cp2y: ty,
            tx,
            ty,
            rgb: PREVIEW_STREAMS[idx]!.rgb,
            thickness: 9.5,
            speed: 0.22 + idx * 0.03,
          });
        });

        if (rightTopRef.current) {
          const r = rightTopRef.current.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            const sx = cx + cr - 6;
            const sy = cy - 10;
            const tx = r.left - stageRect.left + 2;
            const ty = r.top - stageRect.top + r.height / 2;
            const dx = Math.max(48, tx - sx);
            nextPaths.push({
              sx,
              sy,
              cp1x: sx + dx * 0.44,
              cp1y: sy,
              cp2x: tx - dx * 0.52,
              cp2y: ty,
              tx,
              ty,
              rgb: [16, 185, 129],
              thickness: 11,
              speed: 0.24,
            });
          }
        }

        if (rightBottomRef.current) {
          const r = rightBottomRef.current.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            const sx = cx + cr - 6;
            const sy = cy + 10;
            const tx = r.left - stageRect.left + 2;
            const ty = r.top - stageRect.top + r.height / 2;
            const dx = Math.max(48, tx - sx);
            nextPaths.push({
              sx,
              sy,
              cp1x: sx + dx * 0.44,
              cp1y: sy,
              cp2x: tx - dx * 0.52,
              cp2y: ty,
              tx,
              ty,
              rgb: [244, 63, 94],
              thickness: 13,
              speed: 0.28,
            });
          }
        }
      }

      cachedPaths = nextPaths;
    };

    recomputeLayout();
    const initRaf = requestAnimationFrame(recomputeLayout);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(recomputeLayout) : null;
    ro?.observe(stage);
    window.addEventListener('resize', recomputeLayout);

    const draw = (now: number) => {
      const elapsed = reducedMotion ? 0 : (now - start) / 1000;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, stageWidth, stageHeight);

      cachedPaths.forEach((p, idx) => {
        const [r, g, b] = p.rgb;
        const trace = () => {
          ctx.beginPath();
          ctx.moveTo(p.sx, p.sy);
          ctx.bezierCurveTo(p.cp1x, p.cp1y, p.cp2x, p.cp2y, p.tx, p.ty);
        };

        // Outer glow
        ctx.save();
        trace();
        ctx.lineCap = 'round';
        ctx.lineWidth = p.thickness * 2.2;
        ctx.strokeStyle = `rgba(${r},${g},${b},0.08)`;
        ctx.shadowColor = `rgba(${r},${g},${b},0.38)`;
        ctx.shadowBlur = 22;
        ctx.stroke();
        ctx.restore();

        // Tube body
        ctx.save();
        trace();
        ctx.lineCap = 'round';
        ctx.lineWidth = p.thickness;
        ctx.strokeStyle = `rgba(${r},${g},${b},0.32)`;
        ctx.stroke();
        ctx.restore();

        // Filament
        ctx.save();
        trace();
        ctx.lineCap = 'round';
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = `rgba(${r},${g},${b},0.65)`;
        ctx.stroke();
        ctx.restore();

        // Plasma orbs
        for (let k = 0; k < 3; k++) {
          const t = (elapsed * p.speed + k / 3 + idx * 0.19) % 1;
          const px = evalCubic(t, p.sx, p.cp1x, p.cp2x, p.tx);
          const py = evalCubic(t, p.sy, p.cp1y, p.cp2y, p.ty);
          const alpha = Math.sin(t * Math.PI) * 0.9;
          const orb = ctx.createRadialGradient(px, py, 0, px, py, 9);
          orb.addColorStop(0, `rgba(255,255,255,${alpha})`);
          orb.addColorStop(0.3, `rgba(${r},${g},${b},${alpha * 0.85})`);
          orb.addColorStop(1, `rgba(${r},${g},${b},0)`);
          ctx.fillStyle = orb;
          ctx.beginPath();
          ctx.arc(px, py, 9, 0, Math.PI * 2);
          ctx.fill();
        }
      });

      ctx.restore();
      if (!reducedMotion) {
        rafId = requestAnimationFrame(draw);
      }
    };

    rafId = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(initRaf);
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', recomputeLayout);
    };
  }, []);

  return (
    <div className="reactor-void font-ui relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-5 py-8 sm:px-8">
      <div
        ref={stageRef}
        className="relative mx-auto flex h-full w-full max-w-[1360px] items-center justify-between gap-6"
      >
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 h-full w-full"
        />

        {/* Left: Clickable Blueprint Ignition Cards */}
        <div className="relative z-10 hidden w-[310px] shrink-0 flex-col gap-3 lg:flex xl:w-[340px]">
          <div className="mb-1 flex items-center gap-2 px-1">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_#10b981]" />
            <span className="font-mono text-[10px] tracking-[0.16em] text-zinc-500 uppercase">
              Select Factory Blueprint
            </span>
          </div>

          {PREVIEW_STREAMS.map((item, idx) => (
            <button
              key={item.blueprintId}
              ref={(el) => {
                leftRefs.current[idx] = el;
              }}
              className="reactor-card group relative flex cursor-pointer items-center gap-3 overflow-hidden rounded-xl py-3 pr-3.5 pl-4 text-left transition hover:border-white/25"
              onClick={() =>
                item.blueprintId === 'bp_existing_repo'
                  ? onAttachExisting()
                  : onLaunchNew(item.blueprintId)
              }
              style={{
                borderColor: `rgba(${item.rgb.join(',')}, 0.2)`,
              }}
              type="button"
            >
              <CardEdgeRail rgb={item.rgb} />
              <div
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
                style={{
                  backgroundColor: `rgba(${item.rgb.join(',')}, 0.1)`,
                  borderColor: `rgba(${item.rgb.join(',')}, 0.28)`,
                }}
              >
                <StreamKineticGlyph color={item.bright} kind={item.kind} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold text-zinc-100">
                  {item.title}
                </div>
                <div
                  className="mt-0.5 truncate font-mono text-[11px]"
                  style={{ color: item.bright }}
                >
                  {item.metric}
                </div>
                <div className="mt-0.5 truncate text-[10.5px] text-zinc-500">{item.sub}</div>
              </div>
              <div
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border font-mono text-[10px] transition group-hover:scale-105"
                style={{
                  backgroundColor: `rgba(${item.rgb.join(',')}, 0.12)`,
                  borderColor: `rgba(${item.rgb.join(',')}, 0.35)`,
                  color: item.bright,
                }}
              >
                +
              </div>
            </button>
          ))}
        </div>

        {/* Center: Dormant Luminous Factory Reactor Core */}
        <div className="relative z-10 flex flex-1 flex-col items-center justify-center">
          <div className="mb-3 flex flex-col items-center">
            <span className="font-mono text-[11px] text-zinc-500">
              AgentFlow 2.0 · Autonomous Engine
            </span>
            <div className="mt-2 h-12 w-px bg-gradient-to-b from-white/5 to-white/25" />
          </div>

          <div className="relative flex items-center justify-center">
            <div
              aria-hidden="true"
              className="animate-reactor-breathe pointer-events-none absolute -inset-12 rounded-full blur-3xl"
              style={{
                background:
                  'radial-gradient(circle, rgba(16,185,129,0.22) 0%, rgba(244,63,94,0.12) 48%, transparent 72%)',
              }}
            />

            <div
              ref={coreRef}
              className="reactor-core relative flex h-[238px] w-[238px] flex-col items-center justify-center rounded-full px-6 text-center"
              style={{
                boxShadow:
                  '0 0 0 1px rgba(16, 185, 129, 0.45), 0 0 48px rgba(16, 185, 129, 0.18), inset 0 0 28px rgba(0, 0, 0, 0.88)',
              }}
            >
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-[10px] rounded-full border border-white/[0.08]"
              />
              <span className="font-mono text-[10px] tracking-[0.2em] text-emerald-400 uppercase">
                Core Ready
              </span>
              <h1 className="font-display mt-1 text-2xl font-bold tracking-tight text-white">
                Ignite Factory
              </h1>
              <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-400">
                Zero-to-one autonomous repo generation
              </p>

              <button
                className="mt-4 rounded-full bg-emerald-400 px-5 py-2 font-ui text-xs font-semibold text-black shadow-[0_0_24px_rgba(16,185,129,0.4)] transition hover:bg-emerald-300"
                onClick={() => onLaunchNew('bp_fullstack_saas')}
                type="button"
              >
                + Launch Factory
              </button>
            </div>
          </div>

          <div className="mt-3 flex flex-col items-center">
            <div className="mb-2 h-12 w-px bg-gradient-to-b from-white/25 to-white/5" />
            <button
              className="rounded-full border border-white/12 bg-white/[0.03] px-4 py-1.5 font-mono text-[11px] text-zinc-300 transition hover:border-white/30 hover:text-white"
              onClick={onAttachExisting}
              type="button"
            >
              or Attach Existing Repo
            </button>
          </div>
        </div>

        {/* Right: Autonomous Convergence Targets */}
        <div className="relative z-10 hidden w-[290px] shrink-0 flex-col justify-center gap-16 lg:flex xl:w-[320px]">
          <div
            ref={rightTopRef}
            className="reactor-card relative flex items-center justify-between gap-3 overflow-hidden rounded-xl border border-emerald-500/25 px-4 py-4"
          >
            <CardEdgeRail rgb={[16, 185, 129]} />
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10">
                <StreamKineticGlyph color="#6ee7b7" kind="release" />
              </div>
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-zinc-100">
                  Auto-Merge &amp; Preview
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-emerald-400">
                  pipeline/slug · Live :4170+
                </div>
                <div className="mt-0.5 text-[10.5px] text-zinc-500">
                  Isolated worktrees merged into PR
                </div>
              </div>
            </div>
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-emerald-500/35 bg-emerald-500/12 font-mono text-[11px] font-semibold text-emerald-300">
              PR
            </div>
          </div>

          <div
            ref={rightBottomRef}
            className="reactor-card relative flex items-center justify-between gap-3 overflow-hidden rounded-xl border border-rose-500/25 px-4 py-4"
          >
            <CardEdgeRail rgb={[244, 63, 94]} />
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-rose-500/30 bg-rose-500/10">
                <StreamKineticGlyph color="#fda4af" kind="qa" />
              </div>
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-zinc-100">
                  Hard Gates &amp; Self-Healer
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-rose-400">
                  Tests + Build + Escalation
                </div>
                <div className="mt-0.5 text-[10.5px] text-zinc-500">
                  Auto-repairs failures before merge
                </div>
              </div>
            </div>
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-rose-500/35 bg-rose-500/12 font-mono text-[11px] font-semibold text-rose-300">
              QA
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
