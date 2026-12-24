import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;
let dir: string;
let mode: string;

vi.mock('../server/db/connection.js', () => ({ getDb: () => testDb }));
vi.mock('../server/engine/browser-qa-runner.js', async (original) => ({
  ...(await original<typeof import('../server/engine/browser-qa-runner.js')>()),
  runBrowserQaGate: async () => ({
    status: 'passed', exitCode: 0, stdout: '', stderr: '', durationMs: 1, meta: { mode, matchedTerms: [] },
  }),
}));

const { runWorktreeE2eQa } = await import('../server/engine/worktree-e2e-runner.js');

function run(criteria: string[]) {
  testDb.prepare("INSERT INTO pipelines (id, name, status, created) VALUES ('p1', 'App', 'running', 'x')").run();
  testDb.prepare("INSERT INTO pipeline_contracts (id, pipeline_id, version, spec_markdown, acceptance_json, created_at) VALUES ('c1', 'p1', 1, '', ?, 'x')")
    .run(JSON.stringify(criteria));
  const server = "require('http').createServer((q,r)=>r.end('ok')).listen(process.env.PORT,'127.0.0.1')";
  return runWorktreeE2eQa({
    pipelineId: 'p1', workingDir: dir, commandSpec: 'auto', timeoutMs: 20_000,
    customServerPlan: { command: process.execPath, args: ['-e', server], label: 'stub' },
  });
}

beforeEach(() => {
  testDb = createTestDb();
  dir = mkdtempSync(join(tmpdir(), 'af-flow-terms-'));
  mode = 'playwright';
});
afterEach(() => {
  testDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const FLOW = 'fill "Title" with "Milk", then click "Save", then shows "Milk saved"';

it('leaves words used in flow steps to the flow, and still requires the others', async () => {
  const result = await run([FLOW, 'The header reads "Welcome"']);
  expect(result.status).toBe('failed');
  expect(result.meta?.missingTerms).toEqual(['Welcome']);
});

it('passes when every quoted word belongs to a flow step', async () => {
  expect((await run([FLOW])).status).toBe('passed');
});

it('still requires the words when no browser ran the flow', async () => {
  mode = 'http_fallback';
  expect((await run([FLOW])).status).toBe('failed');
});
