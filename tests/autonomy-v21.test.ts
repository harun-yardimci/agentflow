import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;

vi.mock('../server/db/connection.js', () => ({
  getDb: () => testDb,
}));

const {
  detectRecommendedGatesFromSnapshot,
  parseAutonomousPlanJson,
} = await import('../server/services/spec-planner-service.js');
const {
  createVerificationGate,
  runHttpHealthGate,
} = await import('../server/engine/verification-runner.js');
const { extractBlackboardMarkers } = await import('../server/engine/task-runner.js');
const {
  evaluateSupervisorRecovery,
  handleDirectorDirective,
  listBlackboard,
} = await import('../server/engine/director-service.js');
const { runAutonomousFinalDelivery } = await import('../server/engine/pipeline-runner.js');

describe('AgentFlow 2.1 Autonomy Engine', () => {
  let tmpDir: string;
  let server: Server | null = null;

  beforeEach(() => {
    testDb = createTestDb();
    tmpDir = mkdtempSync(join(tmpdir(), 'af-v21-'));

    const insAgent = testDb.prepare(
      'INSERT INTO agents (id, name, default_model, escalation_model) VALUES (?, ?, ?, ?)',
    );
    insAgent.run('architect', 'Atlas', 'claude:sonnet', 'claude:opus');
    insAgent.run('developer', 'Forge', 'codex:gpt-6-sol', 'claude:opus');
    insAgent.run('qa', 'Sentinel', 'claude:sonnet', 'claude:opus');
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    testDb.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses fenced Architect LLM JSON plans with ownedPaths and http_health gates', () => {
    const raw = [
      '```json',
      JSON.stringify({
        specMarkdown: '# Billing Engine\n\n## Contracts\n- REST /api/invoices',
        acceptanceCriteria: ['GET /api/invoices returns 200'],
        clarifications: [
          { id: 'q1', question: 'Currency?', options: ['USD', 'TRY'] },
        ],
        gates: [
          { name: 'Unit Tests', gateType: 'command', command: 'npm test', stageIndex: null, required: true },
          { name: 'Preview Live', gateType: 'http_health', command: 'http://localhost:4170/', stageIndex: 2, required: true },
        ],
        tasks: [
          {
            name: 'Backend API',
            agentId: 'developer',
            stage: 0,
            dependsOnIndices: [],
            ownedPaths: ['server/routes/'],
            prompt: 'Implement invoice endpoints',
            tags: ['backend'],
          },
          {
            name: 'Integration QA',
            agentId: 'qa',
            stage: 1,
            dependsOnIndices: [0, 99],
            ownedPaths: ['tests/'],
            prompt: 'Verify endpoints',
            tags: ['test'],
          },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseAutonomousPlanJson(raw);
    expect(parsed.specMarkdown).toContain('# Billing Engine');
    expect(parsed.acceptanceCriteria).toEqual(['GET /api/invoices returns 200']);
    expect(parsed.gates).toHaveLength(2);
    expect(parsed.gates[1]?.gateType).toBe('http_health');
    expect(parsed.tasks).toHaveLength(2);
    expect(parsed.tasks[0]?.ownedPaths).toEqual(['server/routes/']);
    // Out-of-bounds dependency index 99 is stripped
    expect(parsed.tasks[1]?.dependsOnIndices).toEqual([0]);
  });

  it('recommends runnable gates from package.json workspace snapshot scripts', () => {
    const proposals = detectRecommendedGatesFromSnapshot({
      exists: true,
      topLevelEntries: ['package.json', 'src'],
      packageName: 'demo-app',
      scripts: {
        typecheck: 'tsc --noEmit',
        lint: 'eslint .',
        test: 'vitest run',
        build: 'vite build',
      },
      recentCommits: [],
    });

    expect(proposals.map((p) => p.command)).toEqual([
      'npm run typecheck',
      'npm run lint',
      'npm test',
      'npm run build',
    ]);
  });

  it('extracts and deduplicates [BLACKBOARD] markers from agent outputs', () => {
    const output = `
Completed backend setup.
[BLACKBOARD key="api_base" category="contract"]http://localhost:3101/api[/BLACKBOARD]
[BLACKBOARD category="schema" key="db_tables"]invoices, line_items[/BLACKBOARD]
[BLACKBOARD key="api_base" category="contract"]duplicate ignored[/BLACKBOARD]
`;
    const entries = extractBlackboardMarkers(output);
    expect(entries).toEqual([
      { key: 'api_base', category: 'contract', value: 'http://localhost:3101/api' },
      { key: 'db_tables', category: 'schema', value: 'invoices, line_items' },
    ]);
  });

  it('enforces localhost-only SSRF protection and detects healthy vs error-overlay http_health responses', async () => {
    const blocked = await runHttpHealthGate('http://169.254.169.254/latest/meta-data/', 2000);
    expect(blocked.status).toBe('failed');
    expect(blocked.stderr).toContain('Blocked non-loopback');

    let mode: 'ok' | 'overlay' = 'ok';
    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (mode === 'ok') {
        res.end('<html><body><h1>App Ready</h1></body></html>');
      } else {
        res.end('<html><body><div id="__vite_error_overlay">Syntax error</div></body></html>');
      }
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const okResult = await runHttpHealthGate(`http://127.0.0.1:${port}/`, 3000);
    expect(okResult.status).toBe('passed');
    expect(okResult.stdout).toContain('HTTP 200 OK');

    mode = 'overlay';
    const overlayResult = await runHttpHealthGate(`http://127.0.0.1:${port}/`, 3000);
    expect(overlayResult.status).toBe('failed');
    expect(overlayResult.stderr).toContain('Runtime error overlay detected');
  });

  it('triggers Supervisor recovery once in autopilot mode, prevents loops, and respects budget caps', () => {
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, budget_cap_usd, status, created) VALUES ('p1', 'AutoFactory', ?, 'autopilot', 10, 'running', '2026-12-18T00:00:00Z')",
    ).run(tmpDir);
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, owned_paths_json)
      VALUES ('t1', 'p1', 'Build API', 'developer', 'codex:gpt-6-sol', 'auto', 'failed', 1, 'Build REST API', '["server/"]')
    `).run();

    const first = evaluateSupervisorRecovery('p1', 't1', 'TS2322: Type string is not assignable to number', {
      autoStart: false,
    });
    expect(first.action).toBe('recovery_task_injected');
    expect(first.recoveryTaskId).toBeTruthy();

    // Recovery task uses agent's escalation model and inherits ownedPaths
    const spawned = testDb.prepare('SELECT model, owned_paths_json, name FROM tasks WHERE id = ?')
      .get(first.recoveryTaskId!) as { model: string; owned_paths_json: string; name: string };
    expect(spawned.model).toBe('claude:opus');
    expect(spawned.owned_paths_json).toBe('["server/"]');
    expect(spawned.name).toContain('Supervisor Fix:');

    // Calling again for same source task is ignored (no duplicate recovery tasks)
    const duplicate = evaluateSupervisorRecovery('p1', 't1', 'same error', { autoStart: false });
    expect(duplicate.action).toBe('ignored');

    // If the Supervisor Fix task itself fails, escalate to attention instead of looping
    const escalated = evaluateSupervisorRecovery('p1', first.recoveryTaskId!, 'still failing', {
      autoStart: false,
    });
    expect(escalated.action).toBe('escalated_attention');

    const bb = listBlackboard('p1', 'supervisor');
    expect(bb.length).toBeGreaterThanOrEqual(2);
  });

  it('runs autonomous final integration verification and records delivery summary on blackboard', async () => {
    writeFileSync(join(tmpDir, 'README.md'), '# Delivered App\n', 'utf-8');
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_del', 'DeliveryApp', ?, 'autopilot', 'completed', '2026-12-18T00:00:00Z')",
    ).run(tmpDir);

    createVerificationGate({
      pipelineId: 'p_del',
      name: 'Readme Exists',
      gateType: 'artifact_exists',
      command: 'README.md',
      required: true,
    });

    const delivery = await runAutonomousFinalDelivery('p_del', { skipPreview: true });
    expect(delivery.finalGatesPassed).toBe(true);
    expect(delivery.failedGateNames).toEqual([]);
    expect(delivery.summary).toContain('Factory delivered cleanly');

    const bb = listBlackboard('p_del', 'delivery');
    expect(bb.some((e) => e.key === 'final_delivery_summary')).toBe(true);
  });

  it('blocks non-loopback 302 redirects in http_health gate (SSRF hardening)', async () => {
    server = createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const result = await runHttpHealthGate(`http://127.0.0.1:${port}/`, 3000);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('Blocked non-loopback redirect');
  });

  it('keeps Director control commands anchored so natural task prompts inject as tasks', () => {
    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_dir', 'DirTest', ?, 'autopilot', 'idle', '2026-12-18T00:00:00Z')",
    ).run(tmpDir);

    const stripePrompt = handleDirectorDirective('p_dir', 'Integrate Stripe webhooks for subscription renewals', { autoStart: false });
    expect(stripePrompt.action).toBe('task_injected');

    const chartPrompt = handleDirectorDirective('p_dir', 'Add a budget cap $500 chart to the analytics page', { autoStart: false });
    expect(chartPrompt.action).toBe('task_injected');

    const explicitBudget = handleDirectorDirective('p_dir', 'budget $25', { autoStart: false });
    expect(explicitBudget.action).toBe('budget_updated');
  });
});
