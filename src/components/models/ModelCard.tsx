import { useEffect, useState, type JSX } from 'react';
import { useModels } from '@/context/ModelContext';
import { cn } from '@/lib/utils';
import { CardEdgeRail, StreamKineticGlyph } from '@/components/factory/StreamKineticGlyph';

const PROVIDER_RGB: Record<string, [number, number, number]> = {
  claude: [245, 158, 11],
  gemini: [56, 189, 248],
  codex: [16, 185, 129],
  antigravity: [167, 139, 250],
};
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  Input,
  StatusDot,
} from '@/components/ui';

export interface ModelUsageStats {
  avgDurationLabel: string;
  successRate: number;
  taskCount: number;
  tokens: number;
  totalCost: number;
}

export interface SyncResultSummary {
  provider: string;
  added: string[];
  updated: string[];
  removed: string[];
  error?: string;
}

interface ModelCardProps {
  detecting: boolean;
  enabled: boolean;
  executionMode: 'cli' | 'api';
  hasApiKey: boolean;
  installed: boolean;
  model: string;
  onRecheck: () => Promise<void>;
  onSyncModels: () => Promise<void>;
  onToggle: (model: string) => Promise<void>;
  onUpdateProvider: (
    model: string,
    update: { executionMode?: 'cli' | 'api'; apiKey?: string | null },
  ) => Promise<void>;
  providerLabel: string;
  share: number;
  stats: ModelUsageStats;
  syncResult?: SyncResultSummary;
}

interface InstallHint {
  command: string;
  docsUrl: string;
}

const INSTALL_HINTS: Record<string, InstallHint> = {
  claude: {
    command: 'npm install -g @anthropic-ai/claude-code',
    docsUrl: 'https://docs.claude.com/en/docs/claude-code/setup',
  },
  gemini: {
    command: 'npm install -g @google/gemini-cli',
    docsUrl: 'https://github.com/google-gemini/gemini-cli',
  },
  codex: {
    command: 'npm install -g @openai/codex',
    docsUrl: 'https://github.com/openai/codex',
  },
};

const MODE_HELP =
  'CLI = uses the local provider binary, no key needed. ' +
  'API = uses the provider SDK with your API key, no CLI required.';

function cardTone(
  installed: boolean,
  enabled: boolean,
  executionMode: 'cli' | 'api',
  hasApiKey: boolean,
): 'active' | 'error' | 'warning' {
  if (executionMode === 'api') {
    if (!hasApiKey) return 'error';
    if (!enabled) return 'warning';
    return 'active';
  }
  if (!installed) return 'error';
  if (!enabled) return 'warning';
  return 'active';
}

export function ModelCard({
  detecting,
  enabled,
  executionMode,
  hasApiKey,
  installed,
  model,
  onRecheck,
  onSyncModels,
  onToggle,
  onUpdateProvider,
  providerLabel,
  share,
  stats,
  syncResult,
}: ModelCardProps): JSX.Element {
  const { providers: allProviders } = useModels();
  const providerDef = allProviders.find((p) => p.id === model);
  const modelMeta = {
    color: providerDef?.color ?? '#9CA3AF',
    label: providerDef?.label ?? model,
    bg: providerDef?.bg ?? '#1a1a1a',
  };

  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [savingMode, setSavingMode] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    setApiKeyDraft('');
    setKeyError(null);
  }, [executionMode, hasApiKey, model]);

  const isApi = executionMode === 'api';
  const ready = isApi ? hasApiKey : installed;
  const statusLabel = isApi
    ? hasApiKey ? 'API key set' : 'API key missing'
    : detecting ? 'checking' : installed ? 'installed' : 'missing';

  const handleToggleMode = async () => {
    if (savingMode) return;
    const next: 'cli' | 'api' = isApi ? 'cli' : 'api';
    setSavingMode(true);
    try {
      await onUpdateProvider(model, { executionMode: next });
    } finally {
      setSavingMode(false);
    }
  };

  const handleSaveApiKey = async () => {
    if (!apiKeyDraft.trim()) {
      setKeyError('API key cannot be empty');
      return;
    }
    setSavingKey(true);
    setKeyError(null);
    try {
      await onUpdateProvider(model, { apiKey: apiKeyDraft.trim() });
      setApiKeyDraft('');
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Failed to save API key');
    } finally {
      setSavingKey(false);
    }
  };

  const handleRemoveApiKey = async () => {
    setSavingKey(true);
    setKeyError(null);
    try {
      await onUpdateProvider(model, { apiKey: null });
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Failed to remove API key');
    } finally {
      setSavingKey(false);
    }
  };

  const handleRecheck = async () => {
    setRechecking(true);
    try {
      await onRecheck();
    } finally {
      setRechecking(false);
    }
  };

  const handleCopyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard may be unavailable; ignore
    }
  };

  const handleSyncModels = async () => {
    setSyncing(true);
    try {
      await onSyncModels();
    } catch {
      // error surfaces via syncResult prop
    } finally {
      setSyncing(false);
    }
  };

  const canSync = isApi ? hasApiKey : installed;
  const syncCounts = syncResult
    ? syncResult.added.length + syncResult.updated.length + syncResult.removed.length
    : 0;

  const installHint = INSTALL_HINTS[model];
  const providerRgb: [number, number, number] = PROVIDER_RGB[model] ?? [148, 163, 184];

  return (
    <Card
      className="reactor-card relative overflow-hidden pl-1.5"
      statusTone={cardTone(installed, enabled, executionMode, hasApiKey)}
      style={{
        borderColor: `rgba(${providerRgb.join(',')}, ${ready && enabled ? 0.28 : 0.14})`,
      }}
    >
      <CardEdgeRail energized={ready && enabled} rgb={providerRgb} steady={!(ready && enabled)} />
      <CardHeader className="space-y-2.5 border-b border-white/[0.06]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
              style={{
                backgroundColor: `rgba(${providerRgb.join(',')}, 0.1)`,
                borderColor: `rgba(${providerRgb.join(',')}, 0.28)`,
              }}
            >
              <StreamKineticGlyph
                animated={ready && enabled}
                color={modelMeta.color}
                energized={ready && enabled}
                kind={isApi ? 'backend' : 'cli'}
              />
            </div>
            <div className="flex items-center gap-2">
              <StatusDot tone={ready && enabled ? 'active' : ready ? 'warning' : 'error'} />
              <h3 className="font-display text-sm font-semibold" style={{ color: modelMeta.color }}>
                {modelMeta.label}
              </h3>
            </div>
          </div>
          <Badge size="sm" tone={ready ? 'success' : 'error'}>
            {statusLabel}
          </Badge>
        </div>

        <p className="text-xs text-zinc-400">
          Provider:{' '}
          <span className="font-mono text-zinc-200">
            {providerLabel} · {isApi ? 'API' : 'CLI'}
          </span>
        </p>

        <div className="space-y-2.5 rounded-xl border border-white/[0.07] bg-[#040508] p-3">
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[9.5px] uppercase tracking-[0.14em] text-zinc-500">
                Execution mode
              </span>
              <span
                aria-label={MODE_HELP}
                className="cursor-help rounded-full border border-white/[0.1] px-1.5 font-mono text-[9px] text-zinc-500 hover:text-zinc-300"
                title={MODE_HELP}
              >
                ?
              </span>
            </div>
            <div
              aria-label="Execution mode"
              className="flex gap-1 rounded-full border border-white/[0.08] bg-[#08090e] p-1"
              role="group"
            >
              {(['cli', 'api'] as const).map((mode) => {
                const active = isApi === (mode === 'api');
                return (
                  <button
                    aria-pressed={active}
                    className={cn(
                      'flex-1 cursor-pointer rounded-full px-2.5 py-1 font-mono text-[10.5px] font-semibold uppercase tracking-wide transition-all disabled:opacity-60',
                      active
                        ? 'text-white'
                        : 'text-zinc-500 hover:text-zinc-300',
                    )}
                    disabled={savingMode}
                    key={mode}
                    onClick={() => {
                      if (!active) void handleToggleMode();
                    }}
                    style={
                      active
                        ? {
                            backgroundColor: `rgba(${providerRgb.join(',')}, 0.2)`,
                            boxShadow: `inset 0 0 0 1px rgba(${providerRgb.join(',')}, 0.55)`,
                            color: modelMeta.color,
                          }
                        : undefined
                    }
                    type="button"
                  >
                    {mode === 'api' ? 'API' : 'CLI'}
                  </button>
                );
              })}
            </div>
            <p className="font-mono text-[10.5px] leading-relaxed text-zinc-400">
              {isApi
                ? 'Uses the provider SDK with your API key — no CLI needed.'
                : `Runs the local \`${providerDef?.cliCommand ?? model}\` binary — no API key needed.`}
            </p>
          </div>

          {isApi ? (
            <div className="space-y-1.5 border-t border-white/[0.07] pt-2.5">
              <label className="font-mono text-[9.5px] uppercase tracking-[0.14em] text-zinc-500">
                API Key
              </label>
              <div className="flex gap-1.5">
                <Input
                  className="flex-1 font-mono text-xs"
                  onChange={(event) => setApiKeyDraft(event.target.value)}
                  placeholder={hasApiKey ? '•••••••• (set)' : 'sk-...'}
                  type="password"
                  value={apiKeyDraft}
                />
                <Button
                  disabled={savingKey || !apiKeyDraft.trim()}
                  onClick={() => void handleSaveApiKey()}
                  size="sm"
                  variant="primary"
                >
                  {savingKey ? '...' : 'Save'}
                </Button>
              </div>
              {hasApiKey && (
                <button
                  className="cursor-pointer font-mono text-[10px] text-rose-400 hover:underline"
                  disabled={savingKey}
                  onClick={() => void handleRemoveApiKey()}
                  type="button"
                >
                  Remove key
                </button>
              )}
              {keyError && (
                <p className="font-mono text-[10px] text-rose-400">{keyError}</p>
              )}
            </div>
          ) : (
            <div className="space-y-2 border-t border-white/[0.07] pt-2.5">
              <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                <span className="uppercase tracking-[0.12em] text-zinc-500">CLI status</span>
                <div className="flex items-center gap-2">
                  <span className={installed ? 'text-emerald-400' : 'text-rose-400'}>
                    {detecting || rechecking
                      ? 'checking…'
                      : installed
                        ? 'installed on PATH'
                        : 'not found on PATH'}
                  </span>
                  <button
                    aria-label="Recheck CLI"
                    className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-50"
                    disabled={detecting || rechecking}
                    onClick={() => void handleRecheck()}
                    type="button"
                  >
                    <svg aria-hidden="true" className={cn('h-3 w-3', (detecting || rechecking) && 'animate-spin')} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 16 16">
                      <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 3v3h-3" />
                    </svg>
                  </button>
                </div>
              </div>

              {!installed && !detecting && !rechecking && installHint && (
                <div className="space-y-1.5 rounded-lg border border-rose-500/25 bg-rose-500/[0.06] p-2.5">
                  <div className="font-mono text-[9.5px] uppercase tracking-[0.14em] text-zinc-400">
                    Install via npm
                  </div>
                  <div className="flex items-center gap-1.5">
                    <code className="flex-1 truncate rounded-md border border-white/[0.06] bg-[#040508] px-2 py-1 font-mono text-[10.5px] text-zinc-200">
                      {installHint.command}
                    </code>
                    <button
                      className="cursor-pointer rounded-md border border-white/[0.1] bg-white/[0.04] px-2 py-1 font-mono text-[10px] text-zinc-300 transition hover:border-white/[0.22] hover:text-white"
                      onClick={() => void handleCopyCommand(installHint.command)}
                      type="button"
                    >
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <a
                    className="inline-flex items-center gap-1 font-mono text-[10px] text-amber-300 hover:underline"
                    href={installHint.docsUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    <span>View docs</span>
                    <svg aria-hidden="true" className="h-3 w-3" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 16 16">
                      <path d="M3.5 8h9M9 4.5L12.5 8 9 11.5" />
                    </svg>
                  </a>
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-white/[0.07] pt-2.5">
            <span className="font-mono text-[9.5px] uppercase tracking-[0.14em] text-zinc-500">
              Models
            </span>
            <button
              className="inline-flex cursor-pointer items-center gap-1.5 font-mono text-[10px] text-amber-300 transition hover:text-amber-200 disabled:cursor-not-allowed disabled:text-zinc-600"
              disabled={!canSync || syncing}
              onClick={() => void handleSyncModels()}
              title={
                canSync
                  ? `Discover models via ${isApi ? 'API' : 'CLI'}`
                  : isApi
                    ? 'Add an API key to sync models'
                    : 'Install the CLI to sync models'
              }
              type="button"
            >
              <svg aria-hidden="true" className={cn('h-3 w-3', syncing && 'animate-spin')} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 16 16">
                <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 3v3h-3" />
              </svg>
              {syncing ? 'syncing…' : `Sync via ${isApi ? 'API' : 'CLI'}`}
            </button>
          </div>

          {syncResult && (
            syncResult.error ? (
              <p className="font-mono text-[10px] text-rose-400">
                {syncResult.error}
              </p>
            ) : syncCounts === 0 ? (
              <p className="font-mono text-[10px] text-zinc-500">Up to date</p>
            ) : (
              <p className="font-mono text-[10px] text-emerald-400">
                {syncResult.added.length > 0 && `+${syncResult.added.length} added `}
                {syncResult.updated.length > 0 && `${syncResult.updated.length} updated `}
                {syncResult.removed.length > 0 && `-${syncResult.removed.length} removed`}
              </p>
            )
          )}
        </div>
      </CardHeader>

      <CardBody className="space-y-2.5">
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-mono uppercase tracking-wide text-zinc-500">Tasks</span>
          <span className="font-mono font-semibold text-zinc-100 tabular-nums">{stats.taskCount}</span>
        </div>
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-mono uppercase tracking-wide text-zinc-500">Tokens</span>
          <span className="font-mono font-semibold text-zinc-100 tabular-nums">
            {stats.tokens.toLocaleString()}
          </span>
        </div>
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-mono uppercase tracking-wide text-zinc-500">Avg Duration</span>
          <span className="font-mono font-semibold text-zinc-100 tabular-nums">{stats.avgDurationLabel}</span>
        </div>
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-mono uppercase tracking-wide text-zinc-500">Success</span>
          <span className="font-mono font-semibold text-zinc-100 tabular-nums">
            {stats.successRate.toFixed(1)}%
          </span>
        </div>
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-mono uppercase tracking-wide text-zinc-500">Total Cost</span>
          <span className="font-mono font-semibold text-zinc-100 tabular-nums">
            ${stats.totalCost.toFixed(4)}
          </span>
        </div>

        <div className="space-y-1.5 pt-1">
          <div className="flex items-center justify-between font-mono text-[10px] text-zinc-500 tabular-nums">
            <span>Share</span>
            <span>{share}%</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
            <div
              className="h-full rounded-full transition-all duration-500"
              style={{ backgroundColor: modelMeta.color, width: `${share}%` }}
            />
          </div>
        </div>
      </CardBody>

      <CardFooter className="flex items-center justify-between">
        <span className="font-mono text-[10px] text-zinc-500">
          {enabled ? 'Enabled for execution' : 'Disabled'}
        </span>
        <Button
          disabled={!ready}
          onClick={() => {
            void onToggle(model);
          }}
          size="sm"
          variant={enabled ? 'secondary' : 'primary'}
        >
          {enabled ? 'Disable' : 'Enable'}
        </Button>
      </CardFooter>
    </Card>
  );
}
