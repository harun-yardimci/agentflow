import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from './helpers/test-db.js';

let db: ReturnType<typeof createTestDb>;
vi.mock('../server/db/connection.js', () => ({ getDb: () => db }));

const { assembleInput } = await import('../server/engine/task-runner.js');
const { getContextPacket } = await import('../server/services/context-packet-service.js');

beforeEach(() => {
  db = createTestDb();
  db.exec(`
    INSERT INTO pipelines (id, name, created, working_dir) VALUES ('p', 'Test', '2026', '');
    INSERT INTO tasks (id, pipeline_id, name, agent_id, created_at) VALUES ('t', 'p', 'Test', 'developer', '2026');
    INSERT INTO task_cycles (id, task_id, cycle_number, started_at)
      VALUES ('old', 't', 1, '2025'), ('now', 't', 2, '2026');
  `);
});

afterEach(() => db.close());

function prompt(allowContextCompaction = true) {
  const task = db.prepare('SELECT * FROM tasks').get() as Parameters<typeof assembleInput>[0];
  return assembleInput(task, { id: 'developer', name: 'Test', prompt: '', max_tokens: null },
    { cycleId: 'now', allowContextCompaction, followUpPrompt: 'Current question' });
}

function attempt(id: string, number: number, output: string, cycle = 'now', status = 'completed') {
  db.prepare(`INSERT INTO execution_runs
    (id, task_id, cycle_id, attempt, attempt_number, status, started_at, parsed_output)
    VALUES (?, 't', ?, 1, ?, ?, '2026', ?)`).run(id, cycle, number, status, output);
}

let seq = 0;
function message(role: string, type: string, content: string, run: string | null = 'r') {
  db.prepare(`INSERT INTO conversation_messages
    (id, task_id, cycle_id, run_id, role, message_type, content, created_at)
    VALUES (?, 't', 'now', ?, ?, ?, ?, '2026')`).run(String(++seq), run, role, type, content);
}

describe('follow-up prompt', () => {
  it('preserves early and recent dialogue across noisy provider switches without repeating pending input', () => {
    attempt('r', 1, '');
    message('assistant', 'final_answer', 'Kırağı Misket 683');
    message('user', 'follow_up', 'Foça');
    for (let i = 0; i < 32; i++) {
      message('system', 'json_event', 'noise');
      message('assistant', 'tool_call', 'Read');
      message('assistant', 'stream_text', 'Checking');
    }
    message('user', 'follow_up', 'BORA-924');
    message('assistant', 'final_answer', 'Lacivert');
    message('user', 'follow_up', 'Current question', null);
    const text = prompt();
    expect(text).toMatch(/Kırağı Misket 683[\s\S]*Foça[\s\S]*BORA-924[\s\S]*Lacivert/);
    expect(text).not.toMatch(/noise|Checking|tool_call/);
    expect(text.match(/Current question/g)).toHaveLength(1);
    expect(prompt(false)).toContain('BORA-924');
    expect(prompt(false)).not.toContain('.agentflow/context-packets');
  });

  it('keeps short messages intact even past the generic Markdown compaction threshold', () => {
    attempt('r', 1, '');
    for (let i = 0; i < 8; i++) {
      message('user', 'follow_up', 'Remember this detail for the next few exchanges. '.repeat(3) + 'port-' + i);
      message('assistant', 'final_answer', 'reply-' + i);
    }
    const text = prompt();
    for (let i = 0; i < 8; i++) {
      expect(text).toContain('port-' + i);
      expect(text).toContain(`### Turn ${i + 1} — Assistant\nreply-${i}`);
    }
  });

  it('retains the preceding question alongside a long final answer', () => {
    attempt('r', 1, '');
    message('assistant', 'final_answer', 'Initial response');
    message('user', 'follow_up', 'Remember BORA-924');
    message('assistant', 'final_answer', 'Beginning' + 'a'.repeat(20000) + 'conclusion');
    const text = prompt();
    expect(text).toContain('### Turn 2 — User\nRemember BORA-924');
    expect(text).toContain('### Turn 2 — Assistant\nBeginning');
    expect(text).toContain('conclusion');
    expect(text).not.toContain('a'.repeat(5000));
  });

  it('bounds the inline history and updates the complete packet, including long and late messages', () => {
    attempt('r', 1, '');
    const long = 'x'.repeat(30000) + ' end of original';
    message('assistant', 'final_answer', long);
    for (let i = 0; i < 26; i++) message('user', 'follow_up', 'question ' + i);
    const packetId = (text: string) => text.match(/(ctxpkt_[a-f0-9]+)\.md/)?.[1];
    const first = packetId(prompt());
    expect(first).toBeTruthy();
    message('user', 'follow_up', 'Latest port');
    message('assistant', 'final_answer', 'Latest reply');
    const next = prompt();
    expect(next).toContain('Latest port');
    expect(next).toContain('Latest reply');
    expect(next).not.toContain(long);
    expect(packetId(next)).not.toBe(first);
    const stored = getContextPacket(packetId(next)!);
    expect(stored.originalContent).toContain(long);
    expect(stored.originalContent).toContain('Latest reply');
  });

  it('uses the most recent finished attempt of this cycle even when retry counters reset', () => {
    attempt('first', 1, 'stale');
    attempt('last', 2, 'correct result');
    attempt('other', 9, 'prior cycle', 'old');
    attempt('active', 3, 'in progress', 'now', 'running');
    expect(prompt()).toContain('correct result');
    expect(prompt()).not.toMatch(/prior cycle|stale|in progress/);
  });
});
