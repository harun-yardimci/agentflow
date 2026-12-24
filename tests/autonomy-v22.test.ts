import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db.js';

let testDb: Database.Database;

// These tests cover the HTTP fallback, whether or not Playwright is installed here.
vi.mock('playwright', () => ({ chromium: undefined }));

vi.mock('../server/db/connection.js', () => ({
  getDb: () => testDb,
}));

const {
  createPlaybook,
  distillPlaybookFromHeal,
  findRelevantPlaybooks,
  formatPlaybooksForPrompt,
  listPlaybooks,
} = await import('../server/services/playbook-service.js');
const { selectAdaptiveModel } = await import('../server/engine/model-router.js');
const {
  createGuardrailPolicy,
  deleteGuardrailPolicy,
  evaluateTaskPolicy,
  listGuardrailPolicies,
} = await import('../server/safety/policy-engine.js');
const { isMaskedValue, SENSITIVE_KEYS } = await import('../server/lib/crypto.js');
const {
  captureTaskCheckpoint,
  forkTaskFromCheckpoint,
  listTaskCheckpoints,
  rollbackTaskToCheckpoint,
} = await import('../server/services/checkpoint-service.js');
const { runBrowserQaGate } = await import('../server/engine/browser-qa-runner.js');
const { buildDockerRunArgs } = await import('../server/executor/docker-sandbox.js');
const {
  handleGenericWebhook,
  handleGitHubWebhook,
  listWebhookDeliveries,
  verifyWebhookSignature,
} = await import('../server/services/webhook-service.js');
const { seedBuiltinBlueprints } = await import('../server/services/blueprint-service.js');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
}

describe('AgentFlow 2.2 Full Agentic Suite (Phases 1-3)', () => {
  let tmpDir: string;
  let server: Server | null = null;

  beforeEach(() => {
    testDb = createTestDb();
    tmpDir = mkdtempSync(join(tmpdir(), 'af-v22-'));
    seedBuiltinBlueprints();

    const insAgent = testDb.prepare(
      'INSERT INTO agents (id, name, default_model, escalation_model) VALUES (?, ?, ?, ?)',
    );
    insAgent.run('architect', 'Atlas', 'claude:sonnet', 'claude:opus');
    insAgent.run('developer', 'Forge', 'codex:gpt-6.2-astra', 'claude:opus');
    insAgent.run('designer', 'Pixel', 'claude:sonnet', 'claude:opus');
    insAgent.run('qa', 'Sentinel', 'claude:sonnet', 'claude:opus');
    insAgent.run('deploy', 'Rocket', 'codex:gpt-6.2-sol', 'claude:opus');
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    testDb.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // ─── Phase 1: Playbooks, Adaptive Router & Guardrail Policies ───

  it('stores, matches, bumps usage, and auto-distills cross-project Playbooks', () => {
    createPlaybook({
      title: 'Always close child stdin',
      category: 'style',
      triggerPattern: '*',
      guidance: 'Call proc.stdin.end() immediately when spawning CLI tools.',
    });
    createPlaybook({
      title: 'Tailwind v4 custom select',
      category: 'fix',
      triggerPattern: 'tailwind, css, select',
      guidance: 'Use opaque overlay face for cross-WebView select consistency.',
    });
    createPlaybook({
      title: 'Rust borrow checker tip',
      category: 'lesson',
      triggerPattern: 'rust, cargo',
      guidance: 'Prefer slices over owned Vec in helper signatures.',
    });

    const matches = findRelevantPlaybooks('Fix CSS select arrow styling in Tailwind v4', {
      limit: 5,
      incrementUsage: true,
    });
    expect(matches.map((m) => m.title)).toContain('Tailwind v4 custom select');
    expect(matches.map((m) => m.title)).toContain('Always close child stdin');
    expect(matches.map((m) => m.title)).not.toContain('Rust borrow checker tip');

    const promptBlock = formatPlaybooksForPrompt(matches);
    expect(promptBlock).toContain('Cross-Project Playbook Memory');
    expect(promptBlock).toContain('proc.stdin.end()');

    // Auto-distillation deduplicates and boosts confidence
    const d1 = distillPlaybookFromHeal({
      pipelineId: 'p1',
      pipelineName: 'Factory A',
      taskId: 't1',
      taskName: 'API Routes',
      failedGateNames: ['Vitest'],
      resolutionSummary: 'Added missing created timestamp to SQLite fixture.',
    });
    const d2 = distillPlaybookFromHeal({
      pipelineId: 'p2',
      pipelineName: 'Factory B',
      taskId: 't2',
      taskName: 'API Routes',
      failedGateNames: ['Vitest'],
      resolutionSummary: 'Added missing created timestamp to SQLite fixture.',
    });
    expect(d1?.id).toBe(d2?.id);
    expect((d2?.confidence ?? 0)).toBeGreaterThan(d1?.confidence ?? 0);
    expect(listPlaybooks().length).toBe(4);
  });

  it('adaptively routes routine vs complex tasks across fast/balanced/deep tiers', () => {
    const routine = selectAdaptiveModel({
      pipelineId: 'p_missing',
      taskName: 'Update README typo',
      prompt: 'Fix typo in documentation label.',
      currentModel: 'claude:sonnet',
      tags: ['documentation'],
      force: true,
    });
    expect(routine.tier).toBe('fast');
    expect(routine.selectedModel).toContain('haiku');

    const complex = selectAdaptiveModel({
      pipelineId: 'p_missing',
      taskName: 'Design distributed database migration & OAuth security architecture',
      prompt: 'Refactor concurrency state machine with encryption and schema migration across modules. '.repeat(25),
      currentModel: 'claude:sonnet',
      tags: ['architecture', 'security'],
      ownedPaths: ['server/db/', 'server/auth/', 'server/engine/'],
      healCount: 1,
      force: true,
    });
    expect(complex.tier).toBe('deep');
    expect(complex.selectedModel).toContain('opus');
    expect(complex.changed).toBe(true);
  });

  it('evaluates risk-based guardrail policies (block, require_approval, warn, allow)', () => {
    const seeded = listGuardrailPolicies();
    expect(seeded.length).toBeGreaterThanOrEqual(6);

    const blocked = evaluateTaskPolicy({ text: 'Clean up history and run git push --force origin main' });
    expect(blocked.decision).toBe('block');

    const approval = evaluateTaskPolicy({ text: 'Run DROP TABLE users; and edit .env.production' });
    expect(approval.decision).toBe('require_approval');
    expect(approval.matches.length).toBeGreaterThanOrEqual(2);

    const warned = evaluateTaskPolicy({ text: 'Run npm install zod for schema validation' });
    expect(warned.decision).toBe('warn');

    const clean = evaluateTaskPolicy({ text: 'Implement pure helper function for invoice subtotal calculation' });
    expect(clean.decision).toBe('allow');

    createGuardrailPolicy({
      name: 'Block legacy eval',
      category: 'secrets',
      pattern: '\\beval\\s*\\(',
      action: 'block',
    });
    expect(evaluateTaskPolicy({ text: 'Use eval(userInput) here' }).decision).toBe('block');

    // Review fixes: process.env must NOT false-positive, matches sort highest-severity first,
    // ReDoS nested quantifiers are rejected, and deleting all policies does not resurrect defaults.
    expect(evaluateTaskPolicy({ text: 'Read process.env.NODE_ENV and import.meta.env.MODE' }).decision).toBe('allow');
    const mixed = evaluateTaskPolicy({ text: 'Run npm install foo && git push --force origin main' });
    expect(mixed.decision).toBe('block');
    expect(mixed.matches[0]?.action).toBe('block');

    expect(() =>
      createGuardrailPolicy({
        name: 'Bad ReDoS',
        category: 'network',
        pattern: '(a+)+$',
        action: 'warn',
      }),
    ).toThrow(/nested quantifiers/i);

    for (const p of listGuardrailPolicies()) {
      deleteGuardrailPolicy(p.id);
    }
    expect(listGuardrailPolicies()).toHaveLength(0);
  });

  // ─── Phase 2: Time-Travel Checkpoints & Fork + Browser QA ───

  it('captures immutable git checkpoints, rolls back dirty mutations, and forks a new branch & task', () => {
    const repoDir = join(tmpDir, 'repo');
    const wtDir = join(tmpDir, 'wt');
    execFileSync('mkdir', ['-p', repoDir]);
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'test@agentflow.dev']);
    git(repoDir, ['config', 'user.name', 'AgentFlow Test']);
    writeFileSync(join(repoDir, 'app.ts'), 'export const version = 1;\n', 'utf-8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);

    // Create an isolated worktree so rollback tests full hard reset cleanly
    git(repoDir, ['worktree', 'add', '-b', 'task/demo', wtDir, 'main']);

    testDb.prepare(
      "INSERT INTO pipelines (id, name, working_dir, autonomy_mode, status, created) VALUES ('p_chk', 'ChkFactory', ?, 'autopilot', 'running', '2026-12-19T00:00:00Z')",
    ).run(repoDir);
    testDb.prepare(`
      INSERT INTO tasks (id, pipeline_id, name, agent_id, model, approval, status, stage, input, worktree_path, worktree_status)
      VALUES ('t_chk', 'p_chk', 'Build Feature', 'developer', 'codex:gpt-6.2-astra', 'auto', 'running', 1, 'Original brief', ?, 'active')
    `).run(wtDir);

    // 1. Capture checkpoint v1
    const cp1 = captureTaskCheckpoint({
      pipelineId: 'p_chk',
      taskId: 't_chk',
      taskName: 'Build Feature',
      label: 'Pre-Run Attempt #1',
      workingDir: wtDir,
    });
    expect(cp1).toBeTruthy();
    expect(listTaskCheckpoints('t_chk')).toHaveLength(1);

    // 2. Agent mutates tracked file + adds untracked file, captures dirty snapshot, then breaks code
    writeFileSync(join(wtDir, 'app.ts'), 'export const version = 2;\n', 'utf-8');
    writeFileSync(join(wtDir, 'untracked-helper.ts'), 'export const ok = true;\n', 'utf-8');
    const cpDirty = captureTaskCheckpoint({
      pipelineId: 'p_chk',
      taskId: 't_chk',
      taskName: 'Build Feature',
      label: 'Dirty Mid-Run Snapshot',
      workingDir: wtDir,
    });
    expect(cpDirty).toBeTruthy();

    writeFileSync(join(wtDir, 'app.ts'), 'export const version = 999; // broken\n', 'utf-8');
    git(wtDir, ['add', '-A']);
    git(wtDir, ['commit', '-m', 'broken edit']);
    expect(readFileSync(join(wtDir, 'app.ts'), 'utf-8')).toContain('999');

    // Rolling back while task is actively running must be rejected (409)
    expect(() => rollbackTaskToCheckpoint('t_chk', cp1!.id)).toThrow(/Cannot roll back a running task/i);

    // Pause/fail task then restore dirty checkpoint (preserving untracked file cleanly) and cp1
    testDb.prepare("UPDATE tasks SET status = 'failed' WHERE id = 't_chk'").run();
    const rbDirty = rollbackTaskToCheckpoint('t_chk', cpDirty!.id);
    expect(rbDirty.ok).toBe(true);
    expect(readFileSync(join(wtDir, 'app.ts'), 'utf-8')).toBe('export const version = 2;\n');
    expect(readFileSync(join(wtDir, 'untracked-helper.ts'), 'utf-8')).toBe('export const ok = true;\n');

    // 3. Roll back to cp1
    const rb = rollbackTaskToCheckpoint('t_chk', cp1!.id);
    expect(rb.ok).toBe(true);
    expect(readFileSync(join(wtDir, 'app.ts'), 'utf-8')).toBe('export const version = 1;\n');

    // 4. Fork from cp1 with new steering directive
    const forked = forkTaskFromCheckpoint({
      taskId: 't_chk',
      checkpointId: cp1!.id,
      directive: 'Use an event-driven architecture instead of polling.',
    });
    expect(forked.ok).toBe(true);
    expect(forked.branchName).toMatch(/^fork\//);
    const branches = git(repoDir, ['branch', '--list', forked.branchName]);
    expect(branches).toContain(forked.branchName);

    const spawnedTask = testDb.prepare('SELECT name, branch, input FROM tasks WHERE id = ?')
      .get(forked.forkedTaskId) as { name: string; branch: string; input: string };
    expect(spawnedTask.name).toContain('Fork:');
    expect(spawnedTask.branch).toBe(forked.branchName);
    expect(spawnedTask.input).toContain('event-driven architecture');
  });

  it('enforces localhost SSRF guard and validates live HTML in browser_qa gate', async () => {
    const blocked = await runBrowserQaGate({
      urlSpec: 'http://169.254.169.254/latest/meta-data/',
      pipelineId: 'p_qa',
      timeoutMs: 3000,
    });
    expect(blocked.status).toBe('failed');
    expect(blocked.stderr).toContain('Blocked non-loopback');

    let responseMode: 'ok' | 'error_overlay' | '500' = 'ok';
    server = createServer((_req, res) => {
      if (responseMode === '500') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal Server Error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (responseMode === 'error_overlay') {
        res.end('<html><body><div id="__vite_error_overlay">Compile crash</div></body></html>');
      } else {
        res.end('<html><head><title>Invoice App</title></head><body><h1>Dashboard Ready</h1></body></html>');
      }
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const okRes = await runBrowserQaGate({
      urlSpec: `http://127.0.0.1:${port}/`,
      pipelineId: 'p_qa',
      timeoutMs: 5000,
    });
    expect(okRes.status).toBe('passed');
    expect(okRes.stdout).toContain('Invoice App');

    responseMode = 'error_overlay';
    const overlayRes = await runBrowserQaGate({
      urlSpec: `http://127.0.0.1:${port}/`,
      pipelineId: 'p_qa',
      timeoutMs: 5000,
    });
    expect(overlayRes.status).toBe('failed');

    responseMode = '500';
    const errRes = await runBrowserQaGate({
      urlSpec: `http://127.0.0.1:${port}/`,
      pipelineId: 'p_qa',
      timeoutMs: 5000,
    });
    expect(errRes.status).toBe('failed');
  });

  // ─── Phase 3: Ephemeral Docker Sandbox & Ambient Webhooks ───

  it('builds hardened ephemeral Docker sandbox arguments and sanitizes unsafe overrides', () => {
    const args = buildDockerRunArgs({
      workingDir: tmpDir,
      shellCommand: 'npm test',
      containerName: 'af_test_1',
      config: {
        image: 'node:22-alpine',
        networkMode: 'none',
        memoryLimit: '2g',
        cpuLimit: '2',
      },
    });

    expect(args).toContain('--rm');
    expect(args).toContain('--cap-drop');
    expect(args).toContain('ALL');
    expect(args).toContain('no-new-privileges');
    expect(args).toContain('--network');
    expect(args).toContain('none');
    expect(args).toContain('--memory');
    expect(args).toContain('2g');
    expect(args.slice(-3)).toEqual(['sh', '-lc', 'npm test']);

    // Unsafe image string with shell metacharacters or leading dash falls back to safe default
    const sanitized = buildDockerRunArgs({
      workingDir: tmpDir,
      shellCommand: 'npm test',
      config: { image: 'node:22; rm -rf /' },
    });
    expect(sanitized).toContain('node:22-alpine');
    expect(sanitized).not.toContain('node:22; rm -rf /');
    expect(sanitized).toContain('--read-only');
    expect(sanitized.some((a) => a.startsWith('type=bind,source='))).toBe(true);

    const flagInject = buildDockerRunArgs({
      workingDir: tmpDir,
      shellCommand: 'npm test',
      config: { image: '--privileged' },
    });
    expect(flagInject).toContain('node:22-alpine');
    expect(flagInject).not.toContain('--privileged');

    // Crypto hardening: webhook_secret is encrypted & short-secret mask recognized
    expect(SENSITIVE_KEYS.has('webhook_secret')).toBe(true);
    expect(isMaskedValue('••••••••')).toBe(true);
  });

  it('verifies HMAC-SHA256 webhook signatures and triggers Autopilot Factories from GitHub Issues', () => {
    const secret = 'whsec_test_secret_key';
    const raw = JSON.stringify({ action: 'opened', issue: { number: 42 } });
    const validSig = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');

    expect(verifyWebhookSignature(raw, validSig, secret)).toBe(true);
    expect(verifyWebhookSignature(raw, 'sha256=' + '0'.repeat(64), secret)).toBe(false);
    expect(verifyWebhookSignature(raw, undefined, secret)).toBe(false);

    // Point webhook target parent dir to tmpDir
    testDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('webhook_target_dir', '')").run();

    // Unlabeled issue is ignored
    const ignored = handleGitHubWebhook({
      eventType: 'issues',
      deliveryId: 'del-ignored-1',
      payload: {
        action: 'opened',
        repository: { full_name: 'acme/billing', name: 'billing' },
        issue: { number: 10, title: 'Question about pricing', labels: [{ name: 'question' }] },
      },
      autoStartOverride: false,
    });
    expect(ignored.pipelineId).toBeNull();
    expect(ignored.delivery.status).toBe('ignored');

    // Labeled `agentflow` issue provisions an Autopilot Factory cleanly
    const repoTarget = join(tmpDir, 'gh-target');
    execFileSync('mkdir', ['-p', repoTarget]);
    git(repoTarget, ['init', '-b', 'main']);
    git(repoTarget, ['config', 'user.email', 'test@agentflow.dev']);
    git(repoTarget, ['config', 'user.name', 'AgentFlow Test']);
    writeFileSync(join(repoTarget, 'README.md'), '# Billing\n', 'utf-8');
    git(repoTarget, ['add', '-A']);
    git(repoTarget, ['commit', '-m', 'init']);
    testDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('webhook_target_dir', ?)").run(repoTarget);

    const triggered = handleGitHubWebhook({
      eventType: 'issues',
      deliveryId: 'del-gh-42',
      payload: {
        action: 'labeled',
        repository: { full_name: 'acme/billing', name: 'billing' },
        issue: {
          number: 42,
          title: 'Fix invoice tax rounding bug',
          body: 'Tax rounding fails for 3-decimal currencies.',
          html_url: 'https://github.com/acme/billing/issues/42',
          labels: [{ name: 'agentflow' }, { name: 'bug' }],
        },
      },
      autoStartOverride: false,
    });
    expect(triggered.pipelineId).toBeTruthy();
    expect(triggered.delivery.status).toBe('processed');

    // Duplicate delivery ID returns existing record idempotently
    const dup = handleGitHubWebhook({
      eventType: 'issues',
      deliveryId: 'del-gh-42',
      payload: {
        action: 'labeled',
        repository: { full_name: 'acme/billing', name: 'billing' },
        issue: { number: 42, title: 'Fix invoice tax rounding bug', labels: [{ name: 'agentflow' }] },
      },
      autoStartOverride: false,
    });
    expect(dup.pipelineId).toBe(triggered.pipelineId);

    // Generic webhook trigger
    const generic = handleGenericWebhook({
      name: 'Linear #108 Export CSV',
      intent: 'Add CSV export endpoint for monthly invoices.',
      source: 'linear',
      workingDir: repoTarget,
      autoStart: false,
    });
    expect(generic.pipelineId).toBeTruthy();
    expect(listWebhookDeliveries().length).toBe(3);
  });
});
