import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useModels } from '@/context/ModelContext';
import type { ModelDef, ProviderDef } from '@/lib/api';
import { cn } from '@/lib/utils';

interface ModelSelectorProps {
  className?: string;
  disabled?: boolean;
  onChange: (model: string) => void;
  size?: 'sm' | 'md';
  value: string;
}

const RECENTS_KEY = 'agentflow:recent-models';
const RECENTS_LIMIT = 4;

function readRecents(): string[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeRecents(ids: string[]): void {
  try {
    localStorage.setItem(RECENTS_KEY, JSON.stringify(ids.slice(0, RECENTS_LIMIT)));
  } catch {
    /* storage unavailable (private mode, blocked cookies) — recents are a convenience */
  }
}

/** A flat, keyboard-navigable row. Headings are rendered separately and never focusable. */
export interface ModelRow {
  model: ModelDef;
  /** Set on the first row of a section so the heading renders above it. */
  heading?: string;
}

interface BuildRowsInput {
  models: ModelDef[];
  providers: ProviderDef[];
  query: string;
  recents: string[];
  showLegacy: boolean;
}

/**
 * Flatten the model list into the order the popover renders: recents first (idle
 * only), then one section per provider.
 *
 * A search covers every model, including superseded ones — hiding a tier whose name
 * the user just typed would only look broken. `showLegacy` governs the idle list.
 */
export function buildModelRows({
  models,
  providers,
  query,
  recents,
  showLegacy,
}: BuildRowsInput): ModelRow[] {
  const q = query.trim().toLowerCase();
  const providerLabel = (id: string) => providers.find((p) => p.id === id)?.label ?? id;

  const matches = (m: ModelDef) =>
    !q ||
    m.label.toLowerCase().includes(q) ||
    m.id.toLowerCase().includes(q) ||
    providerLabel(m.provider).toLowerCase().includes(q);

  const visible = (m: ModelDef) => matches(m) && (q !== '' || showLegacy || !m.legacy);

  const out: ModelRow[] = [];

  if (!q) {
    const recentModels = recents
      .map((id) => models.find((m) => m.id === id))
      .filter((m): m is ModelDef => !!m)
      .slice(0, RECENTS_LIMIT);
    recentModels.forEach((model, i) => {
      out.push(i === 0 ? { model, heading: 'Recent' } : { model });
    });
  }

  for (const provider of providers) {
    // sort_order is not unique — a provider re-scanned by model discovery can end up
    // with ties. Fall back to legacy-last and then the label so the list never
    // reshuffles between renders.
    const inProvider = models
      .filter((m) => m.provider === provider.id && visible(m))
      .sort(
        (a, b) =>
          Number(a.legacy) - Number(b.legacy) ||
          a.sortOrder - b.sortOrder ||
          a.label.localeCompare(b.label),
      );
    inProvider.forEach((model, i) => {
      out.push(i === 0 ? { model, heading: provider.label } : { model });
    });
  }

  return out;
}

export function ModelSelector({
  className,
  disabled = false,
  onChange,
  size = 'md',
  value,
}: ModelSelectorProps) {
  const { providers, models, getProviderModels, getProviderKey, getModel } = useModels();

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showLegacy, setShowLegacy] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [recents, setRecents] = useState<string[]>(readRecents);

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const activeProviderId = getProviderKey(value);
  const selected = getModel(value);

  // Stable ref for onChange to avoid infinite effect loops from inline callbacks
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Auto-normalize: if value is a provider-only key (e.g. "claude") that doesn't
  // match any model id, auto-select the first selectable sub-model of that provider.
  useEffect(() => {
    if (!value || models.length === 0) return;
    if (getModel(value)) return; // value already matches a valid model
    const firstSelectable = getProviderModels(activeProviderId).find((m) => m.enabled !== false);
    if (firstSelectable) {
      onChangeRef.current(firstSelectable.id);
    }
  }, [value, models, activeProviderId, getModel, getProviderModels]);

  const hasLegacy = useMemo(() => models.some((m) => m.legacy), [models]);

  const rows = useMemo(
    () => buildModelRows({ models, providers, query, recents, showLegacy }),
    [models, providers, query, recents, showLegacy],
  );

  const selectableIndexes = useMemo(
    () => rows.map((r, i) => (r.model.enabled === false ? -1 : i)).filter((i) => i >= 0),
    [rows],
  );

  // Opening the list starts on the current model so Enter is a no-op, not a surprise.
  useEffect(() => {
    if (!open) return;
    const current = rows.findIndex((r) => r.model.id === value);
    setActiveIndex(current >= 0 ? current : (selectableIndexes[0] ?? 0));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Typing re-filters the list, so the old highlight no longer points at the same row.
  useEffect(() => {
    if (!open) return;
    setActiveIndex(selectableIndexes[0] ?? 0);
  }, [query, showLegacy]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
    else setQuery('');
  }, [open]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-row-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const select = useCallback(
    (model: ModelDef) => {
      if (model.enabled === false) return;
      const next = [model.id, ...recents.filter((id) => id !== model.id)].slice(0, RECENTS_LIMIT);
      setRecents(next);
      writeRecents(next);
      onChange(model.id);
      setOpen(false);
    },
    [onChange, recents],
  );

  const move = (delta: number) => {
    if (selectableIndexes.length === 0) return;
    const pos = selectableIndexes.indexOf(activeIndex);
    const nextPos =
      pos === -1
        ? 0
        : (pos + delta + selectableIndexes.length) % selectableIndexes.length;
    setActiveIndex(selectableIndexes[nextPos]!);
  };

  // Every key this list handles is also stopped here: the drawers and modals that
  // host the selector close themselves on a window-level Escape, so a key that
  // reached them would tear down the whole form instead of just this popover.
  const handleKeyDown = (e: React.KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        e.stopPropagation();
        move(1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        e.stopPropagation();
        move(-1);
        break;
      case 'Enter': {
        e.preventDefault();
        e.stopPropagation();
        const row = rows[activeIndex];
        if (row) select(row.model);
        break;
      }
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        break;
    }
  };

  const isSmall = size === 'sm';
  const selectedProvider = providers.find((p) => p.id === activeProviderId);

  return (
    <div ref={rootRef} className={cn('relative', className)}>
      <button
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label="Model"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'Enter')) {
            e.preventDefault();
            setOpen(true);
          } else if (open && e.key === 'Escape') {
            // Same reason as handleKeyDown: don't let the host drawer see it.
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          }
        }}
        className={cn(
          'flex w-full cursor-pointer items-center gap-2 rounded-lg border border-white/[0.1] bg-[#050609]',
          'font-mono transition-colors hover:border-white/[0.22]',
          isSmall ? 'px-2.5 py-1.5 text-[10px]' : 'px-3 py-2 text-[11px]',
          open && 'border-amber-400/60 ring-2 ring-amber-400/20',
          disabled && 'pointer-events-none opacity-50',
        )}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{
            backgroundColor: selected?.color ?? selectedProvider?.color ?? '#71717a',
            boxShadow: `0 0 8px ${selected?.color ?? selectedProvider?.color ?? '#71717a'}`,
          }}
        />
        <span className="truncate font-semibold" style={{ color: selected?.color }}>
          {selected?.label ?? value ?? 'Select model'}
        </span>
        {!isSmall && selected && selected.costPer1k > 0 && (
          <span className="ml-auto shrink-0 text-zinc-500">${selected.costPer1k}/1k</span>
        )}
        <Chevron className={cn('shrink-0 text-zinc-500', !isSmall && !(selected && selected.costPer1k > 0) && 'ml-auto', isSmall && 'ml-auto')} />
      </button>

      {open && (
        <div
          className={cn(
            'absolute z-50 mt-1.5 w-full min-w-[260px] overflow-hidden rounded-xl',
            'border border-white/[0.1] bg-[#07080d]/98 shadow-[0_24px_64px_rgba(0,0,0,0.88)] backdrop-blur-2xl',
          )}
        >
          <div className="border-b border-white/[0.07] bg-[#050609] p-2">
            <input
              ref={inputRef}
              type="text"
              value={query}
              placeholder="Search models..."
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
              className={cn(
                'w-full rounded-lg border border-white/[0.08] bg-[#08090f] px-2.5 py-1.5',
                'font-mono text-[11px] text-zinc-100 outline-none',
                'placeholder:text-zinc-500 focus:border-amber-400/50',
              )}
            />
          </div>

          <div ref={listRef} role="listbox" className="max-h-64 overflow-y-auto py-1">
            {rows.length === 0 && (
              <p className="px-3 py-3 font-mono text-[11px] text-zinc-500">
                No model matches "{query}"
              </p>
            )}

            {rows.map((row, index) => {
              const { model } = row;
              const isSelected = model.id === value;
              const isActive = index === activeIndex;
              const isModelDisabled = model.enabled === false;

              return (
                <div key={`${row.heading ?? ''}:${model.id}`}>
                  {row.heading && (
                    <p className="px-3 pt-2.5 pb-1 font-mono text-[9px] font-semibold tracking-[0.14em] text-zinc-500 uppercase">
                      {row.heading}
                    </p>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-row-index={index}
                    disabled={isModelDisabled}
                    title={isModelDisabled ? `${model.label} is currently unavailable` : undefined}
                    onMouseEnter={() => !isModelDisabled && setActiveIndex(index)}
                    onClick={() => select(model)}
                    className={cn(
                      'flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] transition-colors',
                      isActive && !isModelDisabled && 'bg-white/[0.07]',
                      isModelDisabled && 'cursor-not-allowed opacity-40',
                    )}
                  >
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: model.color }}
                    />
                    <span
                      className={cn('truncate', isSelected ? 'font-semibold' : 'text-zinc-200')}
                      style={{ color: isSelected ? model.color : undefined }}
                    >
                      {model.label}
                    </span>
                    {model.legacy && (
                      <span className="shrink-0 rounded-full border border-white/[0.1] px-1.5 text-[8.5px] text-zinc-500">
                        old
                      </span>
                    )}
                    <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[10px] text-zinc-500">
                      {model.costPer1k > 0 && <span>${model.costPer1k}/1k</span>}
                      {isSelected && <Check style={{ color: model.color }} />}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>

          {hasLegacy && !query.trim() && (
            <button
              type="button"
              onClick={() => setShowLegacy((v) => !v)}
              className={cn(
                'w-full cursor-pointer border-t border-white/[0.07] bg-[#050609] px-3 py-2 text-left',
                'font-mono text-[10px] text-zinc-400 transition-colors hover:text-zinc-100',
              )}
            >
              {showLegacy ? 'Hide older versions' : 'Show older versions'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Chevron({ className }: { className?: string }) {
  return (
    <svg className={className} width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
      <path d="M1 2.5 L4 5.5 L7 2.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

function Check({ style }: { style?: React.CSSProperties }) {
  return (
    <svg width="8" height="8" viewBox="0 0 8 8" style={style} aria-hidden="true">
      <path d="M1 4 L3 6 L7 1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}
