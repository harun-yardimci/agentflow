import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { renderToStaticMarkup } from 'react-dom/server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Task } from '@/types';
import { TaskCard } from '@/components/pipelines/TaskCard';
import { ModelProvider } from '@/context/ModelContext';
import { createTestDb } from './helpers/test-db.js';

let db: Database.Database;
vi.mock('../server/db/connection.js', () => ({
  getDb: () => db,
  closeDb: () => db?.close(),
  getDbPath: () => ':memory:',
}));

const { createPipeline, listPipelines } = await import('../server/services/pipeline-service.js');
const { bootstrapFactoryProject } = await import('../server/services/project-bootstrap-service.js');
const { createBlueprint, getBlueprint } = await import('../server/services/blueprint-service.js');
const { addDetectedGates } = await import('../server/services/gate-detection-service.js');
const { listPipelineGates, runVerificationGatesForTask } = await import('../server/engine/verification-runner.js');
const { seedSafetyRules } = await import('../server/safety/index.js');
const { createMcpServer } = await import('../mcp/server.js');

describe('default verification gates', () => {
  let dir: string;
  const writeScripts = (scripts: Record<string, string>) =>
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts }));
  const commands = (pipelineId: string) => listPipelineGates(pipelineId).map((gate) => gate.command);

  beforeEach(() => {
    db = createTestDb();
    db.prepare('INSERT INTO agents (id, name, prompt) VALUES (?, ?, ?)').run('a1', 'Agent A', 'prompt');
    dir = mkdtempSync(join(tmpdir(), 'af-gates-'));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds the project checks as required gates with room for slow suites', () => {
    writeScripts({ test: 'vitest run', lint: 'eslint .', dev: 'vite' });
    const { id } = createPipeline({ name: 'P', workingDir: dir });

    expect(commands(id)).toEqual(['npm run lint', 'npm test']);
    expect(listPipelineGates(id).every((gate) => gate.required && gate.timeoutMs === 600_000)).toBe(true);
  });

  it('uses the package manager of the lockfile', () => {
    writeScripts({ test: 'vitest run' });
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
    expect(commands(createPipeline({ name: 'P', workingDir: dir }).id)).toEqual(['pnpm run test']);
  });

  it('skips scripts that always fail or never exit, but keeps workspace and one-shot runs', () => {
    writeScripts({
      test: 'echo "Error: no test specified" && exit 1',
      typecheck: 'tsc -w',
      lint: 'eslint . --watch',
      build: 'npm run build -w packages/app',
    });
    expect(commands(createPipeline({ name: 'P', workingDir: dir }).id)).toEqual(['npm run build']);

    writeScripts({ test: 'react-scripts test', build: 'nodemon build.js' });
    expect(commands(createPipeline({ name: 'R', workingDir: dir }).id)).toEqual([]);
    writeScripts({ test: 'react-scripts test --watchAll=false' });
    expect(commands(createPipeline({ name: 'S', workingDir: dir }).id)).toEqual(['npm test']);

    writeScripts({ test: 'jest --watchAll=false' });
    expect(commands(createPipeline({ name: 'Q', workingDir: dir }).id)).toEqual(['npm test']);
  });

  it('runs the scripts of a repository subfolder from the worktree root and from the folder itself', () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const app = join(dir, "it's app");
    mkdirSync(app);
    writeFileSync(join(app, 'package.json'), JSON.stringify({ scripts: { lint: 'echo linted' } }));
    const [command] = commands(createPipeline({ name: 'P', workingDir: app }).id);
    for (const cwd of [dir, app]) {
      expect(execFileSync('sh', ['-c', command!], { cwd, stdio: 'pipe' }).toString()).toContain('linted');
    }

    mkdirSync(join(app, 'node_modules'));
    expect(commands(createPipeline({ name: 'Q', workingDir: app }).id)).toEqual([]);
  }, 30_000);

  it('uses npm in the sandbox, whose image has no other package manager', () => {
    writeScripts({ lint: 'eslint .' });
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('sandbox_enabled', 'true')").run();
    expect(commands(createPipeline({ name: 'P', workingDir: dir }).id)).toEqual(['npm run lint']);
  });

  it('skips empty gates of stored blueprints', () => {
    const gate = { stageIndex: null, required: true, timeoutMs: 1000 };
    const { config } = getBlueprint('bp_existing_repo');
    const { id } = createBlueprint({ name: 'Old', config: { ...config, defaultGates: [
      { ...gate, name: 'Empty', gateType: 'command', command: '' },
      { ...gate, name: 'Real', gateType: 'command', command: 'make check' },
    ] } });
    const { pipeline } = bootstrapFactoryProject({
      name: 'Old', intent: 'x', blueprintId: id, createNew: false, workingDir: dir, autonomyMode: 'supervised',
    });
    expect(commands(pipeline.id)).toEqual(['make check']);
  });

  it('honors the per-pipeline and global opt-outs', () => {
    writeScripts({ test: 'vitest run' });
    expect(commands(createPipeline({ name: 'P', workingDir: dir, autoGates: false }).id)).toEqual([]);

    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_verification_gates', 'false')").run();
    expect(commands(createPipeline({ name: 'Q', workingDir: dir }).id)).toEqual([]);
  });

  it('does not repeat caller gates, and detection can be run again', () => {
    writeScripts({ test: 'vitest run' });
    const { id } = createPipeline({
      name: 'P', workingDir: dir, gates: [{ name: 'Mine', gateType: 'command', command: 'npm test' }],
    });
    expect(commands(id)).toEqual(['npm test']);

    writeScripts({ test: 'vitest run', build: 'vite build' });
    expect(addDetectedGates(id, dir)).toBe(1);
    expect(addDetectedGates(id, dir)).toBe(0);
  });

  it('adds project checks next to blueprint gates when attaching to a repository', () => {
    writeScripts({ test: 'vitest run', typecheck: 'tsc' });
    const { pipeline } = bootstrapFactoryProject({
      name: 'Attach', intent: 'x', blueprintId: 'bp_existing_repo', createNew: false, workingDir: dir,
      extraCommandGates: [{ name: 'Typecheck', command: 'npm run typecheck' }],
    });
    expect(commands(pipeline.id)).toEqual(['', 'npm run typecheck', 'npm test', '']);
    expect(listPipelineGates(pipeline.id).at(-1)!.gateType).toBe('ai_review');
  });

  it('creates no pipeline when a gate is empty or unsafe', () => {
    seedSafetyRules();
    for (const command of [' ', 'rm -rf /']) {
      expect(() => createPipeline({
        name: 'P', workingDir: dir, gates: [{ name: 'Bad', gateType: 'command', command }],
      })).toThrow();
    }
    expect(listPipelines()).toHaveLength(0);
  });

  it('manages gates over MCP and enforces them on a task', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    await Promise.all([createMcpServer().connect(serverTransport), client.connect(clientTransport)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      return { isError: result.isError === true, text, data: result.isError ? null : JSON.parse(text) };
    };

    const created = await call('create_pipeline', {
      name: 'Native', workingDir: dir, autonomyMode: 'gates_only',
      gates: [{ name: 'Native tests', command: 'exit 3' }],
      tasks: [{ name: 'T', agentId: 'a1', model: 'claude', approval: 'auto', stage: 0, dependsOn: [], input: '' }],
    });
    expect(created.data.autonomyMode).toBe('gates_only');
    const pipelineId = created.data.id as string;
    const taskId = created.data.tasks[0].id as string;

    const verify = () => runVerificationGatesForTask({
      pipelineId, taskId, taskName: 'T', stage: 0, workingDir: dir, runId: null, attemptNumber: 1,
    });
    expect((await verify()).passed).toBe(false);

    const [gate, review] = (await call('list_verification_gates', { pipelineId })).data;
    expect((await call('delete_verification_gate', { gateId: gate.id })).data).toEqual({ deleted: true });
    expect(review.gateType).toBe('ai_review');
    await call('delete_verification_gate', { gateId: review.id });
    await call('add_verification_gate', { pipelineId, taskId, name: 'Task check', command: 'exit 0' });
    expect(await verify()).toMatchObject({ passed: true, totalGates: 1 });

    expect((await call('add_verification_gate', { pipelineId, taskId: 'other', name: 'X', command: 'true' })).isError).toBe(true);
    expect((await call('add_verification_gate', { pipelineId, name: 'Empty' })).isError).toBe(true);
    expect((await call('list_verification_gates', { pipelineId: 'missing' })).isError).toBe(true);

    writeScripts({ test: 'vitest run' });
    expect((await call('detect_verification_gates', { pipelineId })).data.added).toBe(1);
    expect((await call('update_pipeline', { id: pipelineId, autonomyMode: 'supervised' })).data.autonomyMode).toBe('supervised');
    await client.close();
  });

  it('labels only finished work that no gate checked', () => {
    const card = (overrides: Partial<Task>) => renderToStaticMarkup(
      <ModelProvider><TaskCard
        agents={[]} allTasks={[]} isSelected={false}
        onAbort={vi.fn()} onApprove={vi.fn()} onDragStart={vi.fn()} onReject={vi.fn()} onRetry={vi.fn()} onSelect={vi.fn()}
        task={{ id: 't', name: 'T', agentId: 'a1', model: 'claude', approval: 'auto', tags: [], taskType: 'planned', ...overrides } as Task}
      /></ModelProvider>,
    );
    expect(card({ status: 'completed', verificationStatus: 'none' })).toContain('unverified');
    expect(card({ status: 'completed', verificationStatus: 'passed' })).not.toContain('unverified');
    expect(card({ status: 'queued', verificationStatus: 'none' })).not.toContain('unverified');
  });
});
