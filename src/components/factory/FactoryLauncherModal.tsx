import { useEffect, useState } from 'react';
import type { AutonomyMode, ClarificationQuestion, FactoryBlueprint, Pipeline } from '@/types';
import * as api from '@/lib/api';
import { DirectoryPicker } from '@/components/atoms/DirectoryPicker';
import { CardEdgeRail, StreamKineticGlyph, inferKineticKind } from './StreamKineticGlyph';
import { cn } from '@/lib/utils';

const BLUEPRINT_ACCENTS: { rgb: [number, number, number]; bright: string }[] = [
  { rgb: [16, 185, 129], bright: '#6ee7b7' },
  { rgb: [244, 63, 94], bright: '#fda4af' },
  { rgb: [245, 158, 11], bright: '#fcd34d' },
  { rgb: [56, 189, 248], bright: '#7dd3fc' },
  { rgb: [167, 139, 250], bright: '#c4b5fd' },
];

interface FactoryLauncherModalProps {
  open: boolean;
  initialBlueprintId?: string;
  onClose: () => void;
  onCreated: (pipeline: Pipeline) => void;
}

export function FactoryLauncherModal({
  open,
  initialBlueprintId,
  onClose,
  onCreated,
}: FactoryLauncherModalProps) {
  const [blueprints, setBlueprints] = useState<FactoryBlueprint[]>([]);
  const [selectedBlueprintId, setSelectedBlueprintId] = useState(initialBlueprintId || 'bp_fullstack_saas');
  const [name, setName] = useState('');
  const [intent, setIntent] = useState('');
  const [createNew, setCreateNew] = useState(true);
  const [parentDir, setParentDir] = useState('');
  const [existingDir, setExistingDir] = useState('');
  const [autonomyMode, setAutonomyMode] = useState<AutonomyMode>('autopilot');
  const [budgetCapUsd, setBudgetCapUsd] = useState('15');
  const [extraGateCmd, setExtraGateCmd] = useState('');
  const [autoStart, setAutoStart] = useState(false);

  const [questions, setQuestions] = useState<ClarificationQuestion[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [clarifying, setClarifying] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const defaultBp = initialBlueprintId || 'bp_fullstack_saas';
    setSelectedBlueprintId(defaultBp);
    setName('');
    setIntent('');
    setCreateNew(defaultBp !== 'bp_existing_repo');
    setParentDir('');
    setExistingDir('');
    setExtraGateCmd('');
    setAutoStart(false);
    setQuestions([]);
    setAnswers({});
    setError(null);

    api.fetchBlueprints()
      .then((list) => {
        setBlueprints(list);
        if (initialBlueprintId && list.some((b) => b.id === initialBlueprintId)) {
          setSelectedBlueprintId(initialBlueprintId);
        }
      })
      .catch(() => { /* fallback handled by defaults */ });
  }, [open, initialBlueprintId]);

  useEffect(() => {
    const bp = blueprints.find((b) => b.id === selectedBlueprintId);
    if (!bp) return;
    setAutonomyMode(bp.autonomyMode);
    if (bp.defaultBudgetUsd) {
      setBudgetCapUsd(String(bp.defaultBudgetUsd));
    }
    setCreateNew(bp.id !== 'bp_existing_repo');
  }, [blueprints, selectedBlueprintId]);

  if (!open) return null;

  const handleClarify = async () => {
    if (!intent.trim()) {
      setError('Describe what the factory should build first.');
      return;
    }
    setError(null);
    setClarifying(true);
    try {
      const res = await api.clarifyFactoryIntent(intent.trim(), selectedBlueprintId);
      setQuestions(res.questions);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Clarification failed');
    } finally {
      setClarifying(false);
    }
  };

  const handleLaunch = async () => {
    if (!name.trim()) {
      setError('Project name is required.');
      return;
    }
    if (intent.trim().length < 3) {
      setError('Enter a brief goal or specification for the factory.');
      return;
    }
    if (!createNew && !existingDir.trim()) {
      setError('Select an existing working directory.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const parsedBudget = Number.parseFloat(budgetCapUsd);
      const extraGates = extraGateCmd
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((cmd) => ({ name: cmd.slice(0, 48), command: cmd }));

      const answeredQuestions = questions.map((q) => ({
        ...q,
        answer: answers[q.id] || q.options[0],
      }));
      const shouldDeferStart = autoStart && answeredQuestions.length > 0;

      const res = await api.bootstrapFactory({
        name: name.trim(),
        intent: intent.trim(),
        blueprintId: selectedBlueprintId,
        createNew,
        parentDir: createNew ? parentDir.trim() || undefined : undefined,
        workingDir: !createNew ? existingDir.trim() : undefined,
        autonomyMode,
        budgetCapUsd: Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : null,
        synthesizeTasks: true,
        autoStart: shouldDeferStart ? false : autoStart,
        extraCommandGates: extraGates.length > 0 ? extraGates : undefined,
      });

      // Freeze contract BEFORE starting autonomous execution so agents read the finalized SPEC.md
      if (answeredQuestions.length > 0) {
        await api.freezeFactoryContract(res.pipeline.id, {
          clarifications: answeredQuestions,
        });
      }

      if (shouldDeferStart) {
        await api.runPipeline(res.pipeline.id);
      }

      onCreated(res.pipeline);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to launch factory');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="presentation"
    >
      <div
        aria-modal="true"
        className="font-ui relative flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/[0.1] bg-[#040508]/98 text-zinc-100 shadow-[0_28px_90px_rgba(0,0,0,0.92)] backdrop-blur-2xl"
        role="dialog"
      >
        {/* Header */}
        <div className="relative flex shrink-0 items-start justify-between gap-4 overflow-hidden border-b border-white/[0.07] bg-[#06070b] py-4 pr-5 pl-6">
          <CardEdgeRail rgb={[16, 185, 129]} steady />
          <div>
            <div className="flex items-center gap-2">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_#10b981]" />
              <span className="font-mono text-[9.5px] font-semibold tracking-[0.18em] text-zinc-500 uppercase">
                AgentFlow 2.0 // Factory Ignition
              </span>
            </div>
            <h2 className="font-display mt-1 text-base font-semibold text-white">
              Launch Autonomous Project Factory
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">
              Zero-to-one repo provisioning, frozen SPEC contract, verification gates, and parallel multi-agent synthesis.
            </p>
          </div>
          <button
            aria-label="Close launcher"
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-400 transition hover:border-white/[0.2] hover:bg-white/[0.1] hover:text-white"
            onClick={onClose}
            type="button"
          >
            <svg aria-hidden="true" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 16 16">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
          {error && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-rose-200">
              {error}
            </div>
          )}

          {/* Project Name & Intent */}
          <div className="space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
                  Project Name
                </label>
                <input
                  className="w-full rounded-lg border border-white/[0.1] bg-[#08090e] px-3.5 py-2.5 font-mono text-xs text-white placeholder-zinc-500 outline-none transition focus:border-amber-400/60"
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Hane Finans SaaS"
                  value={name}
                />
              </div>
              <div>
                <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
                  Workspace Mode
                </label>
                <div className="grid grid-cols-2 gap-1 rounded-full border border-white/[0.08] bg-[#08090e] p-1">
                  <button
                    className={cn(
                      'cursor-pointer rounded-full py-1.5 text-xs font-medium transition',
                      createNew ? 'bg-amber-500 font-semibold text-black' : 'text-zinc-400 hover:text-white',
                    )}
                    onClick={() => setCreateNew(true)}
                    type="button"
                  >
                    New Project
                  </button>
                  <button
                    className={cn(
                      'cursor-pointer rounded-full py-1.5 text-xs font-medium transition',
                      !createNew ? 'bg-amber-500 font-semibold text-black' : 'text-zinc-400 hover:text-white',
                    )}
                    onClick={() => setCreateNew(false)}
                    type="button"
                  >
                    Existing Repo
                  </button>
                </div>
              </div>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
                  Intent / Goal
                </label>
                <button
                  className="cursor-pointer rounded-full border border-sky-400/25 bg-sky-500/[0.08] px-2.5 py-0.5 font-mono text-[10px] text-sky-300 transition hover:border-sky-400/50 hover:text-sky-200 disabled:opacity-50"
                  disabled={clarifying}
                  onClick={() => void handleClarify()}
                  type="button"
                >
                  {clarifying ? 'Analyzing...' : 'Generate Clarifying Questions'}
                </button>
              </div>
              <textarea
                className="w-full rounded-xl border border-white/[0.1] bg-[#08090e] p-3.5 text-xs leading-relaxed text-white placeholder-zinc-500 outline-none transition focus:border-amber-400/60"
                onChange={(e) => setIntent(e.target.value)}
                placeholder="Describe the product, core features, target stack, and expected behavior..."
                rows={3}
                value={intent}
              />
            </div>
          </div>

          {/* Clarification Questions (if requested) */}
          {questions.length > 0 && (
            <div className="relative space-y-3 overflow-hidden rounded-xl border border-sky-400/25 bg-[#060910] py-4 pr-4 pl-5">
              <CardEdgeRail rgb={[56, 189, 248]} steady />
              <div className="font-mono text-[10px] tracking-[0.16em] text-sky-300 uppercase">
                Spec Clarifications (Locks into SPEC.md)
              </div>
              {questions.map((q) => (
                <div key={q.id} className="space-y-1.5">
                  <div className="text-xs font-medium text-zinc-200">{q.question}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {q.options.map((opt) => {
                      const picked = (answers[q.id] ?? q.options[0]) === opt;
                      return (
                        <button
                          key={opt}
                          className={cn(
                            'cursor-pointer rounded-full border px-3 py-1 text-[11px] transition',
                            picked
                              ? 'border-sky-400/70 bg-sky-500/20 text-sky-100'
                              : 'border-white/[0.08] bg-[#040508] text-zinc-400 hover:border-white/[0.2] hover:text-zinc-200',
                          )}
                          onClick={() => setAnswers((prev) => ({ ...prev, [q.id]: opt }))}
                          type="button"
                        >
                          {opt}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Blueprint Picker */}
          <div className="space-y-2">
            <div className="font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
              Factory Blueprint
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {blueprints.map((bp, idx) => {
                const active = bp.id === selectedBlueprintId;
                const accent = BLUEPRINT_ACCENTS[idx % BLUEPRINT_ACCENTS.length]!;
                const kind = inferKineticKind({ name: bp.name, category: bp.category });
                return (
                  <button
                    key={bp.id}
                    className={cn(
                      'reactor-card relative flex cursor-pointer flex-col gap-2 overflow-hidden rounded-xl py-3 pr-3 pl-4 text-left transition',
                      active
                        ? 'bg-[#0b0d14] text-white'
                        : 'text-zinc-300 hover:border-white/25',
                    )}
                    onClick={() => setSelectedBlueprintId(bp.id)}
                    style={{
                      borderColor: active
                        ? `rgba(${accent.rgb.join(',')}, 0.65)`
                        : 'rgba(255, 255, 255, 0.08)',
                      boxShadow: active
                        ? `0 0 24px rgba(${accent.rgb.join(',')}, 0.14)`
                        : undefined,
                    }}
                    type="button"
                  >
                    <CardEdgeRail energized={active} rgb={accent.rgb} steady={!active} />
                    <div className="flex items-center gap-2">
                      <div
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border"
                        style={{
                          backgroundColor: `rgba(${accent.rgb.join(',')}, ${active ? 0.16 : 0.08})`,
                          borderColor: `rgba(${accent.rgb.join(',')}, ${active ? 0.45 : 0.22})`,
                        }}
                      >
                        <StreamKineticGlyph animated={active} color={accent.bright} energized={active} kind={kind} />
                      </div>
                      <div className="min-w-0 truncate text-xs font-semibold text-white">
                        {bp.name}
                      </div>
                    </div>
                    <div className="line-clamp-2 text-[11px] leading-relaxed text-zinc-400">
                      {bp.description}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Directory Picker */}
          <div>
            <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
              {createNew ? 'Parent Directory (optional — defaults to ~/agentflow-projects)' : 'Existing Repository Path'}
            </label>
            <DirectoryPicker
              onChange={createNew ? setParentDir : setExistingDir}
              placeholder={createNew ? '~/agentflow-projects' : '/path/to/repo'}
              value={createNew ? parentDir : existingDir}
            />
          </div>

          {/* Autonomy Policy, Budget & Verification Gates */}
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
                      'cursor-pointer rounded-full py-1.5 font-mono text-[10px] uppercase transition',
                      autonomyMode === m ? 'bg-white/[0.14] font-semibold text-white' : 'text-zinc-500 hover:text-zinc-200',
                    )}
                    onClick={() => setAutonomyMode(m)}
                    type="button"
                  >
                    {m.replace('_', ' ')}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
                Budget Cap (USD)
              </label>
              <input
                className="w-full rounded-lg border border-white/[0.1] bg-[#08090e] px-3.5 py-2 font-mono text-xs text-white outline-none transition focus:border-amber-400/60"
                min="1"
                onChange={(e) => setBudgetCapUsd(e.target.value)}
                placeholder="15"
                step="1"
                type="number"
                value={budgetCapUsd}
              />
            </div>
          </div>

          <div>
            <label className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
              Extra Verification Gate Commands (one per line, optional)
            </label>
            <textarea
              className="w-full rounded-xl border border-white/[0.1] bg-[#08090e] p-3 font-mono text-[11px] text-zinc-200 placeholder-zinc-600 outline-none transition focus:border-amber-400/60"
              onChange={(e) => setExtraGateCmd(e.target.value)}
              placeholder={'npm run typecheck\nnpm test'}
              rows={2}
              value={extraGateCmd}
            />
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] bg-[#06070b] px-6 py-3.5">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
            <input
              checked={autoStart}
              className="accent-emerald-400"
              onChange={(e) => setAutoStart(e.target.checked)}
              type="checkbox"
            />
            Start autonomous execution immediately
          </label>
          <div className="flex items-center gap-2">
            <button
              className="cursor-pointer rounded-full px-4 py-1.5 text-xs font-medium text-zinc-400 transition hover:text-white"
              onClick={onClose}
              type="button"
            >
              Cancel
            </button>
            <button
              className="cursor-pointer rounded-full bg-emerald-400 px-5 py-2 text-xs font-semibold text-black shadow-[0_0_24px_rgba(16,185,129,0.3)] transition hover:bg-emerald-300 disabled:opacity-50"
              disabled={submitting}
              onClick={() => void handleLaunch()}
              type="button"
            >
              {submitting ? 'Provisioning...' : 'Launch Factory'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
