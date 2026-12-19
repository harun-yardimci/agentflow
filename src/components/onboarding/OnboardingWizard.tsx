import { useState, useEffect, useCallback } from 'react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui';
import { CardEdgeRail, StreamKineticGlyph } from '@/components/factory/StreamKineticGlyph';
import * as api from '@/lib/api';

type Step = 0 | 1 | 2;

interface ProviderStatus {
  claude: boolean;
  gemini: boolean;
  codex: boolean;
  antigravity: boolean;
}

interface SetupFormData {
  approval_mode: 'auto' | 'manual';
}

const STEP_LABELS = ['Welcome', 'Providers', 'Configure'] as const;

function StepIndicator({ current }: { current: Step }) {
  return (
    <div className="flex items-center gap-2">
      {STEP_LABELS.map((label, i) => (
        <div key={label} className="flex items-center gap-2">
          <div
            className={cn(
              'flex h-6 w-6 items-center justify-center rounded-full',
              'font-mono text-[10px] font-semibold transition-colors',
              i < current
                ? 'bg-accent-green/20 text-accent-green'
                : i === current
                  ? 'bg-accent-orange/20 text-accent-orange'
                  : 'bg-surface-3 text-text-dim',
            )}
          >
            {i < current ? (
              <svg
                width="10"
                height="10"
                viewBox="0 0 10 10"
                fill="none"
                className="text-accent-green"
              >
                <path
                  d="M2 5L4.5 7.5L8 3"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              i + 1
            )}
          </div>
          <span
            className={cn(
              'font-mono text-[10px] tracking-wider uppercase',
              i === current ? 'text-text-secondary' : 'text-text-dim',
            )}
          >
            {label}
          </span>
          {i < STEP_LABELS.length - 1 && (
            <div
              className={cn(
                'mx-1 h-px w-8',
                i < current ? 'bg-accent-green/30' : 'bg-border-primary',
              )}
            />
          )}
        </div>
      ))}
    </div>
  );
}

function WelcomeStep() {
  return (
    <div className="flex flex-col items-center text-center">
      <div
        className={cn(
          'mb-5 flex h-16 w-16 items-center justify-center',
          'rounded-full border border-emerald-400/35 bg-emerald-500/10 shadow-[0_0_32px_rgba(16,185,129,0.22)]',
        )}
      >
        <StreamKineticGlyph color="#6ee7b7" energized kind="architect" />
      </div>

      <h2 className="font-display mb-2 text-lg font-semibold text-white">
        Welcome to AgentFlow 2.0
      </h2>

      <p className="mb-6 max-w-sm text-xs leading-relaxed text-zinc-400">
        AgentFlow orchestrates autonomous AI coding agents across parallel
        factories with isolated worktrees, hard verification gates, and self-healing loops.
      </p>

      <div className="grid w-full max-w-md grid-cols-3 gap-2.5">
        {[
          { title: 'Factories', desc: 'Parallel task waves' },
          { title: 'Workforce', desc: 'Claude, Gemini, Codex' },
          { title: 'Self-Heal', desc: 'Automated QA gates' },
        ].map((item) => (
          <div
            key={item.title}
            className="rounded-xl border border-white/[0.08] bg-[#08090e] p-3 text-center"
          >
            <div className="mb-1 font-mono text-[11px] font-semibold text-white">
              {item.title}
            </div>
            <div className="font-mono text-[9.5px] text-zinc-500">
              {item.desc}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ProviderStep({
  providers,
  detecting,
}: {
  providers: ProviderStatus;
  detecting: boolean;
}) {
  const providerList: { key: keyof ProviderStatus; label: string; desc: string }[] = [
    { key: 'claude', label: 'Claude CLI', desc: 'Anthropic Claude Code' },
    { key: 'gemini', label: 'Gemini CLI', desc: 'Google Gemini' },
    { key: 'codex', label: 'Codex CLI', desc: 'OpenAI Codex' },
    { key: 'antigravity', label: 'Antigravity CLI', desc: 'Google Antigravity (agy)' },
  ];

  return (
    <div className="flex flex-col items-center">
      <h2 className="mb-1 text-lg font-semibold text-text-primary">
        Provider Detection
      </h2>
      <p className="mb-6 font-mono text-xs text-text-muted">
        Checking which CLI tools are installed on your system.
      </p>

      <div className="w-full max-w-sm space-y-2">
        {providerList.map(({ key, label, desc }) => {
          const found = providers[key];
          return (
            <div
              key={key}
              className={cn(
                'flex items-center gap-3 rounded-xl border p-3.5 transition-colors',
                detecting
                  ? 'border-white/[0.08] bg-[#08090e]'
                  : found
                    ? 'border-emerald-500/35 bg-emerald-500/[0.08]'
                    : 'border-white/[0.08] bg-[#08090e]',
              )}
            >
              <div
                className={cn(
                  'flex h-8 w-8 items-center justify-center rounded-lg',
                  detecting
                    ? 'bg-surface-3'
                    : found
                      ? 'bg-accent-green/10'
                      : 'bg-surface-3',
                )}
              >
                {detecting ? (
                  <div className="h-3 w-3 animate-spin rounded-full border border-text-dim border-t-text-secondary" />
                ) : found ? (
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 14 14"
                    fill="none"
                    className="text-accent-green"
                  >
                    <path
                      d="M3 7L6 10L11 4"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : (
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    fill="none"
                    className="text-text-dim"
                  >
                    <path
                      d="M3 3L9 9M9 3L3 9"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                    />
                  </svg>
                )}
              </div>

              <div className="flex-1">
                <div
                  className={cn(
                    'font-mono text-xs font-semibold',
                    detecting
                      ? 'text-text-secondary'
                      : found
                        ? 'text-accent-green'
                        : 'text-text-dim',
                  )}
                >
                  {label}
                </div>
                <div className="font-mono text-[10px] text-text-muted">
                  {desc}
                </div>
              </div>

              <span
                className={cn(
                  'font-mono text-[10px]',
                  detecting
                    ? 'text-text-dim'
                    : found
                      ? 'text-accent-green'
                      : 'text-text-dim',
                )}
              >
                {detecting ? 'checking...' : found ? 'installed' : 'not found'}
              </span>
            </div>
          );
        })}
      </div>

      {!detecting && !providers.claude && !providers.gemini && !providers.codex && !providers.antigravity && (
        <div className="mt-4 w-full max-w-sm rounded-lg border border-accent-orange/30 bg-accent-orange-bg px-4 py-3 text-center">
          <div className="font-mono text-[11px] font-semibold text-accent-orange">No providers detected</div>
          <p className="mt-1 font-mono text-[10px] leading-relaxed text-text-secondary">
            You can still continue setup. Install at least one CLI tool later to enable task execution.
          </p>
        </div>
      )}

      {!detecting && (providers.claude || providers.gemini || providers.codex || providers.antigravity) && (
        <p className="mt-4 max-w-sm text-center font-mono text-[10px] leading-relaxed text-text-dim">
          You can install missing providers later. AgentFlow will only use
          the models that have a corresponding CLI available.
        </p>
      )}
    </div>
  );
}

function ConfigStep({
  formData,
  onUpdate,
}: {
  formData: SetupFormData;
  onUpdate: (data: Partial<SetupFormData>) => void;
}) {
  return (
    <div className="flex flex-col items-center">
      <h2 className="mb-1 text-lg font-semibold text-text-primary">
        Configuration
      </h2>
      <p className="mb-6 font-mono text-xs text-text-muted">
        Set your project defaults. These can be changed later in Settings.
      </p>

      <div className="w-full max-w-sm space-y-5">
        {/* Approval Mode */}
        <div>
          <label className="mb-1.5 block font-mono text-[10px] tracking-widest text-text-muted uppercase">
            Default Approval Mode
          </label>
          <div className="flex gap-2">
            {(
              [
                {
                  id: 'manual' as const,
                  label: 'Manual',
                  desc: 'Review and approve each task before execution',
                },
                {
                  id: 'auto' as const,
                  label: 'Auto',
                  desc: 'Tasks run automatically when dependencies are met',
                },
              ] as const
            ).map((mode) => (
              <button
                key={mode.id}
                type="button"
                onClick={() => onUpdate({ approval_mode: mode.id })}
                className={cn(
                  'flex-1 cursor-pointer rounded-xl border px-4 py-3 text-left transition-all',
                  formData.approval_mode === mode.id
                    ? 'border-amber-400/70 bg-amber-500/12 shadow-[0_0_20px_rgba(245,158,11,0.12)]'
                    : 'border-white/[0.08] bg-[#08090e] hover:border-white/[0.2]',
                )}
              >
                <div className="flex items-center gap-2">
                  <div
                    className={cn(
                      'h-3 w-3 rounded-full border-2 transition-colors',
                      formData.approval_mode === mode.id
                        ? 'border-accent-orange bg-accent-orange'
                        : 'border-text-dim bg-transparent',
                    )}
                  >
                    {formData.approval_mode === mode.id && (
                      <div className="m-px h-1.5 w-1.5 rounded-full bg-surface-0" />
                    )}
                  </div>
                  <span
                    className={cn(
                      'font-mono text-xs font-semibold',
                      formData.approval_mode === mode.id
                        ? 'text-accent-orange'
                        : 'text-text-secondary',
                    )}
                  >
                    {mode.label}
                  </span>
                </div>
                <div className="mt-1 pl-5 font-mono text-[10px] text-text-muted">
                  {mode.desc}
                </div>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

interface OnboardingWizardProps {
  onComplete: () => void;
}

export function OnboardingWizard({ onComplete }: OnboardingWizardProps) {
  const [step, setStep] = useState<Step>(0);
  const [providers, setProviders] = useState<ProviderStatus>({
    claude: false,
    gemini: false,
    codex: false,
    antigravity: false,
  });
  const [detecting, setDetecting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [formData, setFormData] = useState<SetupFormData>({
    approval_mode: 'manual',
  });

  const detectProvidersCb = useCallback(async () => {
    setDetecting(true);
    try {
      const result = await api.detectProviders();
      setProviders({
        claude: result['claude'] ?? false,
        gemini: result['gemini'] ?? false,
        codex: result['codex'] ?? false,
        antigravity: result['antigravity'] ?? false,
      });
    } catch (err) {
      console.error('Provider detection failed:', err);
    } finally {
      setDetecting(false);
    }
  }, []);

  useEffect(() => {
    if (step === 1) {
      detectProvidersCb();
    }
  }, [step, detectProvidersCb]);

  const updateFormData = useCallback((partial: Partial<SetupFormData>) => {
    setFormData((prev) => ({ ...prev, ...partial }));
  }, []);

  const handleComplete = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const payload: Record<string, string> = {
        approval_mode: formData.approval_mode,
      };
      const result = await api.submitSetup(payload);
      if (result.ok) {
        onComplete();
      } else {
        setError('Setup failed. Please try again.');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      setError(`Setup failed: ${message}`);
    } finally {
      setSubmitting(false);
    }
  };

  const canGoNext = (): boolean => {
    if (step === 1 && detecting) return false;
    return true;
  };

  const goNext = () => {
    if (step < 2) {
      setStep((step + 1) as Step);
    }
  };

  const goBack = () => {
    if (step > 0) {
      setStep((step - 1) as Step);
    }
  };

  return (
    <div className="reactor-void font-ui fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className={cn(
          'animate-fade-in relative w-full max-w-lg overflow-hidden rounded-2xl border border-white/[0.1]',
          'bg-[#040508]/98 shadow-[0_28px_90px_rgba(0,0,0,0.92)] backdrop-blur-2xl',
        )}
      >
        {/* Header */}
        <div className="relative flex items-center justify-between overflow-hidden border-b border-white/[0.07] bg-[#06070b] py-4 pr-6 pl-7">
          <CardEdgeRail rgb={[16, 185, 129]} steady />
          <span className="font-mono text-[10px] font-semibold tracking-[0.18em] text-zinc-400 uppercase">
            Factory Setup
          </span>
          <StepIndicator current={step} />
        </div>

        {/* Content */}
        <div className="px-6 py-8">
          {step === 0 && <WelcomeStep />}
          {step === 1 && (
            <ProviderStep providers={providers} detecting={detecting} />
          )}
          {step === 2 && (
            <ConfigStep formData={formData} onUpdate={updateFormData} />
          )}
        </div>

        {/* Error */}
        {error && (
          <div className="mx-6 mb-3 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2.5">
            <span className="font-mono text-[11px] text-rose-300">{error}</span>
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-white/[0.07] bg-[#06070b] px-6 py-3.5">
          <div>
            {step > 0 && (
              <Button variant="ghost" size="sm" onClick={goBack} disabled={submitting}>
                Back
              </Button>
            )}
          </div>
          <div>
            {step < 2 ? (
              <Button
                variant="primary"
                size="sm"
                onClick={goNext}
                disabled={!canGoNext()}
              >
                Next
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                onClick={handleComplete}
                disabled={submitting}
              >
                {submitting ? 'Setting up...' : 'Complete Setup'}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
