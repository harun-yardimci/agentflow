import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let db: Database.Database;

const execSyncMock = vi.fn<(cmd: string, opts?: unknown) => string>();
const readFileSyncMock = vi.fn<(path: string, encoding: string) => string>();

vi.mock('node:child_process', () => ({
  execSync: execSyncMock,
}));

vi.mock('node:fs', () => ({
  readFileSync: readFileSyncMock,
}));

vi.mock('../server/db/connection.js', () => ({
  getDb: () => db,
  closeDb: () => {
    db?.close();
  },
}));

const { discoverModels } = await import('../server/services/model-discovery.js');

describe('Model Discovery', () => {
  beforeEach(() => {
    db = createTestDb();
    db.prepare(`
      INSERT INTO providers (id, label, color, bg, cli_command, sort_order, enabled)
      VALUES ('codex', 'Codex', '#22C55E', '#071710', 'codex', 2, 1)
    `).run();
    db.prepare(`
      INSERT INTO providers (id, label, color, bg, cli_command, sort_order, enabled)
      VALUES ('antigravity', 'Antigravity', '#8B5CF6', '#120A20', 'agy', 3, 1)
    `).run();

    execSyncMock.mockReset();
    readFileSyncMock.mockReset();
  });

  afterEach(() => {
    db.close();
  });

  it('discovers Codex models from the local models cache when available', async () => {
    execSyncMock.mockImplementation((cmd) => {
      if (cmd === 'which codex') {
        return '/usr/local/bin/codex';
      }
      return '';
    });

    readFileSyncMock.mockReturnValue(JSON.stringify({
      models: [
        {
          slug: 'gpt-5.4',
          display_name: 'gpt-5.4',
          visibility: 'list',
          supported_in_api: true,
          priority: 1,
        },
        {
          slug: 'gpt-hidden',
          display_name: 'gpt-hidden',
          visibility: 'hide',
          supported_in_api: true,
          priority: 2,
        },
        {
          slug: 'gpt-local-only',
          display_name: 'gpt-local-only',
          visibility: 'list',
          supported_in_api: false,
          priority: 3,
        },
      ],
    }));

    const results = await discoverModels('codex');
    const models = db.prepare(
      'SELECT id, label, cli_flag, sort_order FROM models WHERE provider = ? ORDER BY sort_order ASC'
    ).all('codex') as Array<{
      id: string;
      label: string;
      cli_flag: string | null;
      sort_order: number;
    }>;

    expect(results).toEqual([
      {
        provider: 'codex',
        added: ['codex:gpt-5.4'],
        updated: [],
        removed: [],
      },
    ]);
    expect(models).toEqual([
      {
        id: 'codex:gpt-5.4',
        label: 'gpt-5.4',
        cli_flag: 'gpt-5.4',
        sort_order: 1,
      },
    ]);
  });

  it('discovers Gemini 4 and Claude 5.5 models from agy CLI output', async () => {
    execSyncMock.mockImplementation((cmd) => {
      if (cmd === 'which agy') return '/usr/local/bin/agy';
      if (cmd.startsWith('agy models')) {
        return [
          'gemini-4-neon-high        Gemini 4 Neon (High)',
          'gemini-4-neon-low         Gemini 4 Neon (Low)',
          'gemini-4-carbon-high      Gemini 4 Carbon (High)',
          'claude-opus-5-5-high      Claude Opus 5.5 (High)',
        ].join('\n');
      }
      return '';
    });

    const results = await discoverModels('antigravity');
    const models = db.prepare(
      'SELECT id, label, cli_flag, sort_order, legacy FROM models WHERE provider = ? ORDER BY sort_order ASC'
    ).all('antigravity');

    expect(results).toEqual([
      {
        provider: 'antigravity',
        added: [
          'antigravity:gemini-4-neon',
          'antigravity:gemini-4-carbon',
          'antigravity:claude-opus-5-5',
        ],
        updated: [],
        removed: [],
      },
    ]);
    expect(models).toEqual([
      { id: 'antigravity:gemini-4-neon', label: 'Gemini 4 Neon', cli_flag: 'gemini-4-neon-high', sort_order: 0, legacy: 0 },
      { id: 'antigravity:gemini-4-carbon', label: 'Gemini 4 Carbon', cli_flag: 'gemini-4-carbon-high', sort_order: 1, legacy: 0 },
      { id: 'antigravity:claude-opus-5-5', label: 'Claude Opus 5.5 (agy)', cli_flag: 'claude-opus-5-5-high', sort_order: 2, legacy: 0 },
    ]);
  });

  it('falls back to curated Gemini 4 + legacy Antigravity catalog when agy models returns empty', async () => {
    execSyncMock.mockImplementation((cmd) => cmd === 'which agy' ? '/usr/local/bin/agy' : '');

    await discoverModels('antigravity');
    const models = db.prepare(
      'SELECT id, cli_flag, sort_order, legacy FROM models WHERE provider = ? ORDER BY sort_order ASC'
    ).all('antigravity') as Array<{ id: string; cli_flag: string; sort_order: number; legacy: number }>;

    expect(models[0]).toEqual({
      id: 'antigravity:gemini-4-neon',
      cli_flag: 'gemini-4-neon-high',
      sort_order: 0,
      legacy: 0,
    });
    expect(models.some((m) => m.id === 'antigravity:gemini-3.8-flash' && m.legacy === 1)).toBe(true);
  });

  it('keeps the named Codex product tiers when scanning the binary', async () => {
    execSyncMock.mockImplementation((cmd) => {
      if (cmd === 'which codex') return '/usr/local/bin/codex';
      if (cmd.startsWith('strings ')) {
        return ['gpt-6-astra', 'gpt-6-sol', 'gpt-5.6-terra', 'gpt-5.5', 'gpt-5.6-solXconcat'].join('\n');
      }
      return '';
    });
    // No models cache on disk, so discovery falls back to the binary scan.
    readFileSyncMock.mockImplementation(() => { throw new Error('ENOENT'); });

    await discoverModels('codex');
    const models = db.prepare(
      'SELECT id FROM models WHERE provider = ? ORDER BY id ASC'
    ).all('codex');

    expect(models).toEqual([
      { id: 'codex:gpt-5.5' },
      { id: 'codex:gpt-5.6-terra' },
      { id: 'codex:gpt-6-astra' },
      { id: 'codex:gpt-6-sol' },
    ]);
  });
});
