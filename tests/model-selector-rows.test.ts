import { describe, expect, it } from 'vitest';
import { buildModelRows } from '@/components/atoms/ModelSelector';
import type { ModelDef, ProviderDef } from '@/lib/api';

const providers: ProviderDef[] = [
  { id: 'claude', label: 'Claude', color: '#D97706', bg: '#1C1208', cliCommand: 'claude', sortOrder: 0, enabled: true, executionMode: 'cli', hasApiKey: false },
  { id: 'codex', label: 'Codex', color: '#22C55E', bg: '#071710', cliCommand: 'codex', sortOrder: 1, enabled: true, executionMode: 'cli', hasApiKey: false },
];

function model(id: string, label: string, provider: string, sortOrder: number, legacy = false): ModelDef {
  return {
    id, provider, label,
    color: '#fff', bg: '#000', costPer1k: 0, cliFlag: id,
    sortOrder, enabled: true, legacy,
  };
}

const models: ModelDef[] = [
  model('claude:opus', 'Claude Opus 5.5', 'claude', 1),
  model('claude:fable', 'Claude Fable 5.1', 'claude', 0),
  model('claude:opus-legacy', 'Claude Opus 5 (Legacy)', 'claude', 5, true),
  model('codex:gpt-6-astra', 'GPT 6 Astra', 'codex', 0),
  model('codex:gpt-5.5', 'GPT 5.5', 'codex', 6, true),
];

const base = { models, providers, query: '', recents: [], showLegacy: false };

describe('buildModelRows', () => {
  it('groups by provider in sort order and hides superseded models by default', () => {
    const rows = buildModelRows(base);

    expect(rows.map((r) => r.model.id)).toEqual([
      'claude:fable',
      'claude:opus',
      'codex:gpt-6-astra',
    ]);
    expect(rows.filter((r) => r.heading).map((r) => r.heading)).toEqual(['Claude', 'Codex']);
  });

  it('includes superseded models once the toggle is on', () => {
    const rows = buildModelRows({ ...base, showLegacy: true });

    expect(rows.map((r) => r.model.id)).toEqual([
      'claude:fable',
      'claude:opus',
      'claude:opus-legacy',
      'codex:gpt-6-astra',
      'codex:gpt-5.5',
    ]);
  });

  it('searches superseded models even while the toggle is off', () => {
    const rows = buildModelRows({ ...base, query: '5.5' });

    // Both the current Opus 5.5 and the superseded GPT 5.5 match.
    expect(rows.map((r) => r.model.id)).toEqual(['claude:opus', 'codex:gpt-5.5']);
  });

  it('matches on provider name and model id, not just the label', () => {
    // A provider-name search returns that provider's whole list, superseded included.
    expect(buildModelRows({ ...base, query: 'codex' }).map((r) => r.model.id))
      .toEqual(['codex:gpt-6-astra', 'codex:gpt-5.5']);
    expect(buildModelRows({ ...base, query: 'gpt-6' }).map((r) => r.model.id))
      .toEqual(['codex:gpt-6-astra']);
  });

  it('puts recents on top when idle and drops them during a search', () => {
    const recents = ['codex:gpt-6-astra', 'claude:fable'];

    const idle = buildModelRows({ ...base, recents });
    expect(idle.slice(0, 2).map((r) => r.model.id)).toEqual(['codex:gpt-6-astra', 'claude:fable']);
    expect(idle[0]?.heading).toBe('Recent');

    const searching = buildModelRows({ ...base, recents, query: 'fable' });
    expect(searching.map((r) => r.model.id)).toEqual(['claude:fable']);
    expect(searching[0]?.heading).toBe('Claude');
  });

  it('ignores recent ids that no longer resolve to a model', () => {
    const rows = buildModelRows({ ...base, recents: ['codex:gpt-4o', 'claude:opus'] });

    expect(rows[0]).toEqual({ model: models[0], heading: 'Recent' });
  });
});

describe('buildModelRows ordering is stable', () => {
  // Model discovery can leave ties in sort_order, so the list must still have one
  // deterministic order — current tiers first, then legacy, then by label.
  const tied: ModelDef[] = [
    model('claude:haiku', 'Claude Haiku 4.5', 'claude', 2),
    model('claude:opus-legacy', 'Claude Opus 5 (Legacy)', 'claude', 2, true),
    model('claude:sonnet', 'Claude Sonnet 5', 'claude', 2),
    model('claude:opus', 'Claude Opus 5.5', 'claude', 0),
    model('claude:fable', 'Claude Fable 5.1', 'claude', 0),
  ];

  it('keeps superseded models below current ones and breaks remaining ties by label', () => {
    const rows = buildModelRows({
      models: tied, providers, query: '', recents: [], showLegacy: true,
    });

    expect(rows.map((r) => r.model.id)).toEqual([
      'claude:fable',        // slot 0, label sorts before Opus 5.5
      'claude:opus',         // slot 0
      'claude:haiku',        // slot 2
      'claude:sonnet',       // slot 2
      'claude:opus-legacy',  // legacy sinks below every current tier
    ]);
  });

  it('produces the same order regardless of the input order', () => {
    const forwards = buildModelRows({ models: tied, providers, query: '', recents: [], showLegacy: true });
    const backwards = buildModelRows({ models: [...tied].reverse(), providers, query: '', recents: [], showLegacy: true });

    expect(backwards.map((r) => r.model.id)).toEqual(forwards.map((r) => r.model.id));
  });
});
