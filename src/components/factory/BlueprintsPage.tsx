import { useEffect, useState } from 'react';
import type { AutonomyMode, FactoryBlueprint } from '@/types';
import * as api from '@/lib/api';
import { Button, Input, Modal, Textarea } from '@/components/ui';
import { cn } from '@/lib/utils';
import { CardEdgeRail, StreamKineticGlyph, inferKineticKind } from './StreamKineticGlyph';

interface BlueprintsPageProps {
  onLaunchFromBlueprint: (blueprintId: string) => void;
}

const BLUEPRINT_ACCENTS: { rgb: [number, number, number]; bright: string }[] = [
  { rgb: [16, 185, 129], bright: '#6ee7b7' },
  { rgb: [244, 63, 94], bright: '#fda4af' },
  { rgb: [245, 158, 11], bright: '#fcd34d' },
  { rgb: [56, 189, 248], bright: '#7dd3fc' },
  { rgb: [167, 139, 250], bright: '#c4b5fd' },
];

export function BlueprintsPage({ onLaunchFromBlueprint }: BlueprintsPageProps) {
  const [blueprints, setBlueprints] = useState<FactoryBlueprint[]>([]);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);

  // Create Blueprint modal draft
  const [bpName, setBpName] = useState('');
  const [bpCategory, setBpCategory] = useState('fullstack');
  const [bpDesc, setBpDesc] = useState('');
  const [bpAutonomy, setBpAutonomy] = useState<AutonomyMode>('autopilot');
  const [bpBudget, setBpBudget] = useState('15');
  const [bpStagesText, setBpStagesText] = useState('Architecture, Implementation, Verification');
  const [bpGateCmd, setBpGateCmd] = useState('npm test');
  const [bpRules, setBpRules] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  useEffect(() => {
    api.fetchBlueprints()
      .then(setBlueprints)
      .finally(() => setLoading(false));
  }, []);

  const handleDelete = async (id: string) => {
    await api.deleteFactoryBlueprint(id);
    setBlueprints((prev) => prev.filter((b) => b.id !== id));
  };

  const handleCreateBlueprint = async () => {
    const trimmedName = bpName.trim();
    if (!trimmedName) {
      setCreateError('Blueprint name is required.');
      return;
    }

    const stageNames = bpStagesText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (stageNames.length === 0) {
      setCreateError('Provide at least one stage name.');
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      const parsedBudget = Number.parseFloat(bpBudget);
      const defaultGates: FactoryBlueprint['config']['defaultGates'] = [
        {
          name: 'Clean Git Commit',
          gateType: 'git_clean_commit',
          command: '',
          stageIndex: null,
          required: true,
          timeoutMs: 60_000,
        },
      ];
      if (bpGateCmd.trim()) {
        defaultGates.push({
          name: 'Verification Command',
          gateType: 'command',
          command: bpGateCmd.trim(),
          stageIndex: null,
          required: true,
          timeoutMs: 120_000,
        });
      }

      const created = await api.createFactoryBlueprint({
        name: trimmedName,
        description: bpDesc.trim() || `Custom ${bpCategory} factory blueprint`,
        category: bpCategory.trim() || 'custom',
        autonomyMode: bpAutonomy,
        defaultBudgetUsd: Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : null,
        config: {
          enabledAgents: ['architect', 'developer', 'qa'],
          stages: stageNames.map((name, idx) => ({
            name,
            color: BLUEPRINT_ACCENTS[idx % BLUEPRINT_ACCENTS.length]!.bright,
            maxParallel: idx === 1 ? 3 : 1,
          })),
          defaultGates,
          defaultRules: bpRules.trim(),
          taskTemplates: stageNames.map((name, idx) => ({
            name: `${name} Stream`,
            agentId: idx === 0 ? 'architect' : idx === stageNames.length - 1 ? 'qa' : 'developer',
            stage: idx,
            dependsOnIndices: idx === 0 ? [] : [idx - 1],
            ownedPaths: [],
            promptTemplate: `Execute the ${name} phase for {{projectName}}.\n\nGoal: {{intent}}`,
            tags: [bpCategory.trim() || 'custom'],
          })),
        },
      });

      setBlueprints((prev) => [...prev, created]);
      setBpName('');
      setBpDesc('');
      setBpRules('');
      setShowCreate(false);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Failed to create blueprint');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="reactor-void font-ui flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-6xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.06] pb-5">
          <div>
            <div className="flex items-center gap-2">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_#10b981]" />
              <span className="font-mono text-[10px] tracking-[0.2em] text-zinc-500 uppercase">
                AgentFlow 2.0 // Factory Blueprints
              </span>
            </div>
            <h1 className="font-display mt-1 text-xl font-semibold text-white">
              Autonomous Project Templates
            </h1>
            <p className="mt-1 text-xs text-zinc-400">
              Declarative factory graphs with pre-wired agent roles, budgets, isolated worktrees, and hard verification gates.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <span className="rounded-full border border-white/[0.08] bg-[#08090d] px-3 py-1 font-mono text-[11px] text-zinc-400 tabular-nums">
              {blueprints.length} templates
            </span>
            <button
              className="cursor-pointer rounded-full bg-emerald-400 px-4 py-1.5 text-xs font-semibold text-black shadow-[0_0_20px_rgba(16,185,129,0.28)] transition hover:bg-emerald-300"
              onClick={() => {
                setCreateError(null);
                setShowCreate(true);
              }}
              type="button"
            >
              + New Blueprint
            </button>
          </div>
        </div>

        {loading ? (
          <div className="font-mono text-xs text-zinc-500">Loading blueprints...</div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {blueprints.map((bp, idx) => {
              const accent = BLUEPRINT_ACCENTS[idx % BLUEPRINT_ACCENTS.length]!;
              const kind = inferKineticKind({
                name: bp.name,
                category: bp.category,
              });

              return (
                <div
                  key={bp.id}
                  className="reactor-card group relative flex flex-col justify-between overflow-hidden rounded-xl py-5 pr-5 pl-6 transition"
                  style={{ borderColor: `rgba(${accent.rgb.join(',')}, 0.2)` }}
                >
                  <CardEdgeRail rgb={accent.rgb} steady />

                  <div className="space-y-3.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <div
                          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border"
                          style={{
                            backgroundColor: `rgba(${accent.rgb.join(',')}, 0.1)`,
                            borderColor: `rgba(${accent.rgb.join(',')}, 0.28)`,
                          }}
                        >
                          <StreamKineticGlyph color={accent.bright} kind={kind} />
                        </div>
                        <div className="min-w-0">
                          <span
                            className="font-mono text-[10px] tracking-wider uppercase"
                            style={{ color: accent.bright }}
                          >
                            {bp.category}
                          </span>
                          <h2 className="font-display truncate text-base font-semibold text-white">
                            {bp.name}
                          </h2>
                        </div>
                      </div>
                      <span className="shrink-0 rounded-full border border-white/[0.08] bg-white/[0.03] px-2.5 py-0.5 font-mono text-[9.5px] text-zinc-300 uppercase">
                        {bp.autonomyMode.replace('_', ' ')}
                      </span>
                    </div>

                    <p className="text-xs leading-relaxed text-zinc-400">{bp.description}</p>

                    {/* Stage sequence */}
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {bp.config.stages.map((st, sIdx) => (
                        <span
                          key={`${st.name}-${sIdx}`}
                          className="rounded-md border border-white/[0.07] bg-[#040508] px-2 py-0.5 font-mono text-[10px] text-zinc-300"
                        >
                          {sIdx + 1}. {st.name}
                        </span>
                      ))}
                    </div>

                    {/* Meta stats */}
                    <div className="grid grid-cols-3 gap-2 border-t border-white/[0.06] pt-3 font-mono text-[10px] text-zinc-400 tabular-nums">
                      <div>
                        <div className="text-zinc-500">CREW</div>
                        <div className="mt-0.5 text-zinc-200">{bp.config.enabledAgents.length} agents</div>
                      </div>
                      <div>
                        <div className="text-zinc-500">GATES</div>
                        <div className="mt-0.5 text-emerald-300">{bp.config.defaultGates.length} default</div>
                      </div>
                      <div>
                        <div className="text-zinc-500">BUDGET</div>
                        <div className="mt-0.5 text-amber-300">
                          {bp.defaultBudgetUsd ? `$${bp.defaultBudgetUsd}` : 'Open'}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="mt-5 flex items-center justify-between gap-2 pt-1">
                    <button
                      className="flex-1 cursor-pointer rounded-full border py-2 text-xs font-semibold transition"
                      onClick={() => onLaunchFromBlueprint(bp.id)}
                      style={{
                        backgroundColor: `rgba(${accent.rgb.join(',')}, 0.14)`,
                        borderColor: `rgba(${accent.rgb.join(',')}, 0.42)`,
                        color: accent.bright,
                      }}
                      type="button"
                    >
                      Launch Factory
                    </button>
                    {!bp.isBuiltin && (
                      <button
                        className="cursor-pointer rounded-full border border-rose-500/35 px-3.5 py-2 text-xs text-rose-300 transition hover:bg-rose-500/15"
                        onClick={() => void handleDelete(bp.id)}
                        type="button"
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        accentRgb={[16, 185, 129]}
        className="max-w-[600px]"
        description="Define a reusable factory template with stages, autonomy policy, budget cap, and verification gates."
        eyebrow="Factory Template Author"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button onClick={() => setShowCreate(false)} size="sm" variant="ghost">
              Cancel
            </Button>
            <Button disabled={creating} onClick={() => void handleCreateBlueprint()} size="sm" variant="primary">
              {creating ? 'Creating...' : 'Save Blueprint'}
            </Button>
          </div>
        }
        onOpenChange={setShowCreate}
        open={showCreate}
        title="New Factory Blueprint"
      >
        <div className="space-y-4">
          {createError && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
              {createError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
                Blueprint Name
              </label>
              <Input
                onChange={(e) => setBpName(e.target.value)}
                placeholder="e.g. Go Microservice + gRPC"
                value={bpName}
              />
            </div>
            <div>
              <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
                Category
              </label>
              <Input
                onChange={(e) => setBpCategory(e.target.value)}
                placeholder="fullstack, backend, cli, mobile"
                value={bpCategory}
              />
            </div>
          </div>

          <div>
            <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
              Description
            </label>
            <Input
              onChange={(e) => setBpDesc(e.target.value)}
              placeholder="Short summary of what this factory template builds"
              value={bpDesc}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
                Autonomy Mode
              </label>
              <div className="grid grid-cols-3 gap-1 rounded-full border border-white/[0.08] bg-[#08090e] p-1">
                {(['autopilot', 'gates_only', 'supervised'] as const).map((m) => (
                  <button
                    key={m}
                    className={cn(
                      'cursor-pointer rounded-full py-1.5 font-mono text-[9.5px] uppercase transition',
                      bpAutonomy === m ? 'bg-white/[0.14] font-semibold text-white' : 'text-zinc-500 hover:text-zinc-200',
                    )}
                    onClick={() => setBpAutonomy(m)}
                    type="button"
                  >
                    {m.replace('_', ' ')}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
                Default Budget (USD)
              </label>
              <Input
                min="1"
                onChange={(e) => setBpBudget(e.target.value)}
                step="1"
                type="number"
                value={bpBudget}
              />
            </div>
          </div>

          <div>
            <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
              Stages (comma-separated)
            </label>
            <Input
              onChange={(e) => setBpStagesText(e.target.value)}
              placeholder="Architecture, Core Build, QA & Hardening"
              value={bpStagesText}
            />
          </div>

          <div>
            <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
              Default Verification Gate Command (optional)
            </label>
            <Input
              onChange={(e) => setBpGateCmd(e.target.value)}
              placeholder="npm test"
              value={bpGateCmd}
            />
          </div>

          <div>
            <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
              Default Factory Rules (optional)
            </label>
            <Textarea
              onChange={(e) => setBpRules(e.target.value)}
              placeholder="Coding standards, architecture constraints, test expectations..."
              rows={3}
              value={bpRules}
            />
          </div>
        </div>
      </Modal>
    </div>
  );
}
