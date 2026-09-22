/**
 * The seeded defaults point at model ids by string, so nothing type-checks the link:
 * retiring or renaming a model silently leaves an agent, a routing rule or a column
 * default aimed at a model that no longer exists, and the picker then has to fall
 * back to whatever the provider lists first.
 */
import Database from 'better-sqlite3';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTables } from '../server/db/schema.js';
import { seedDatabase } from '../server/db/seed.js';
import { AGENT_TEMPLATES, ROUTING_RULES } from '@/constants';

let db: Database.Database;
let modelIds: Set<string>;

beforeAll(() => {
  db = new Database(':memory:');
  createTables(db);
  seedDatabase(db);
  const rows = db.prepare('SELECT id FROM models').all() as { id: string }[];
  modelIds = new Set(rows.map((r) => r.id));
});

describe('seeded defaults resolve to a real model', () => {
  it('seeds the starter crew with models that exist', () => {
    const agents = db.prepare('SELECT id, default_model FROM agents').all() as {
      id: string;
      default_model: string;
    }[];

    expect(agents.length).toBeGreaterThan(0);
    const dangling = agents.filter((a) => !modelIds.has(a.default_model));
    expect(dangling).toEqual([]);
  });

  it('keeps the frontend agent templates in sync with the seeded crew', () => {
    const seeded = db.prepare('SELECT id, default_model FROM agents').all() as {
      id: string;
      default_model: string;
    }[];
    const seededById = new Map(seeded.map((a) => [a.id, a.default_model]));

    for (const template of AGENT_TEMPLATES) {
      expect(modelIds.has(template.defaultModel)).toBe(true);
      // Templates mirror the seeded crew — a drift between them shows a stale default.
      expect(template.defaultModel).toBe(seededById.get(template.id));
    }
  });

  it('points every routing rule at a model that exists', () => {
    for (const rule of ROUTING_RULES) {
      expect(modelIds.has(rule.model)).toBe(true);
    }
  });

  it('uses a real model for the tasks, agents and routines column defaults', () => {
    const columnDefaults = ['tasks', 'agents', 'routines'].flatMap((table) => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string;
        dflt_value: string | null;
      }[];
      return columns
        .filter((c) => (c.name === 'model' || c.name === 'default_model') && c.dflt_value)
        .map((c) => ({ table, value: c.dflt_value!.replace(/^'|'$/g, '') }));
    });

    expect(columnDefaults.length).toBe(3);
    for (const d of columnDefaults) {
      expect(modelIds.has(d.value)).toBe(true);
    }
  });
});
