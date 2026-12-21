import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConversationMessage, ExecutionRun } from '@/types';
import { buildConversation, conversationText, splitAnnouncements, type ChatSource, type ChatEntry } from '@/lib/task-conversation';
import { ChatMessage } from '@/components/pipelines/TaskConversation';
import { parseCliOutput } from '@/lib/output-parser';
import { createIncrementalConversationState, ingestStdoutConversationChunk } from '../server/engine/incremental-conversation.js';

const run: ExecutionRun = {
  id: 'r1', taskId: 'task', cycleId: 'cycle', attempt: 1, attemptNumber: 1, status: 'completed',
  startedAt: '', completedAt: null, stdout: '', stderr: '', tokens: 0, durationMs: 0, exitCode: 0,
  executorType: 'cli', model: 'codex:test', provider: 'codex', error: null, followUpPrompt: null,
  isFollowUp: false, sessionId: null, parsedOutput: null,
};
function message(messageType: string, content: string, role: ConversationMessage['role'] = 'assistant'): ConversationMessage {
  return {
    id: messageType, messageType, content, role, taskId: 'task', cycleId: 'cycle', runId: 'r1',
    createdAt: '', agentId: 'dev', provider: run.provider ?? null, modelUsed: run.model, meta: {},
  };
}
function rows(props: Partial<ChatSource>) {
  return buildConversation({ attempts: [run], messages: [], latest: true, running: false, ...props });
}
function html(entries: ChatEntry[]) {
  return renderToStaticMarkup(<>{entries.map(row =>
    <ChatMessage key={row.id} row={row} agentId="dev" />)}</>);
}

describe('task conversation', () => {
  it('keeps an empty historical run empty for both rendering and copying', () => {
    const old = rows({ latest: false, attempts: [], fallback: 'another run', live: { runId: 'r2', stream: 'another run' } });
    expect(old).toEqual([]);
    expect(conversationText(old)).toBe('');
    expect(rows({ attempts: [], fallback: 'legacy output' })[0]?.text).toBe('legacy output');
  });

  it('keeps Codex updates separate from the final answer, including previously saved transcripts', () => {
    const stdout = ['Checking', 'Done'].map(text =>
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } })).join('\n') + '\n';
    const state = createIncrementalConversationState('r1');
    ingestStdoutConversationChunk(state, stdout);
    expect([...state.drafts.values()].map(d => d.content)).toEqual(['Checking', 'Done']);
    expect(parseCliOutput(stdout).content).toBe('Done');
    const entries = rows({ attempts: [{ ...run, stdout }], messages: [
      message('stream_text', 'Checking'), message('final_answer', 'Checking\n\nDone'),
    ] });
    expect(entries.find(e => e.kind === 'final')?.text).toBe('Done');
    expect(conversationText(entries)).toBe('[Assistant] Checking\n\n[Assistant] Done');
    expect(html(entries)).toContain('Copy answer');
  });

  it.each(['codex', 'claude'])('updates one %s stream in place without cross-run or stale output', provider => {
    const source = { attempts: [{ ...run, provider, status: 'running' }], running: true,
      messages: [message('stream_text', 'Testing')] };
    const live = rows({ ...source, live: { runId: 'r1', stream: 'Testing now' } });
    expect(conversationText(live)).toBe('[Assistant] Testing now');
    expect(live[0]?.id).toBe('stream_text');
    for (const snapshot of [{ runId: 'r1', stream: 'Test' }, { runId: 'r2', stream: 'Testing something else' }]) {
      expect(conversationText(rows({ ...source, live: snapshot }))).toBe('[Assistant] Testing');
    }
  });

  it('shows a system failure with its attempt and a retry on the timeline', () => {
    const output = html(rows({ messages: [
      message('error', 'Disconnected', 'system'), message('event', 'Retry started', 'system'),
    ] }));
    expect(output).toContain('role="alert"');
    expect(output).toContain('Execution error · Attempt 1');
    expect(output).toContain('Retry started');
    expect(output).not.toContain('<article');
  });

  it('joins Gemini deltas verbatim and preserves a partial Claude answer after a tool', () => {
    const gemini = ['Mer', 'haba', ' dünya'].map(content =>
      JSON.stringify({ type: 'message', role: 'assistant', delta: true, content })).join('\n');
    expect(parseCliOutput(gemini).content).toBe('Merhaba dünya');
    expect(parseCliOutput(gemini, true).content).toBe('Merhaba dünya');
    const claude = [
      '{"type":"assistant","message":{"content":[{"type":"text","text":"Checking"}]}}',
      '{"type":"stream_event","event":{"type":"message_start"}}',
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Done"}}}',
    ].join('\n');
    expect(parseCliOutput(claude, true).content).toBe('Done');
  });

  it('keeps diagnostic messages out of both chat and clipboard, even after the final poll', () => {
    const entries = rows({ live: { runId: run.id, stream: 'Done' }, messages: [
      message('follow_up', 'Please check', 'user'),
      message('raw_stderr', 'internal trace', 'system'),
      message('json_event', '{"type":"turn.completed"}', 'system'),
      message('session_init', 'init', 'system'), message('final_answer', 'Done'),
    ] });
    expect(conversationText(entries)).toBe('[You] Please check\n\n[Assistant] Done');
    expect(entries.find(e => e.kind === 'details')?.diagnostics).toHaveLength(3);
    expect(html(entries)).not.toMatch(/internal trace|turn.completed|Session initialized|JSON event/);
  });

  it('coalesces tool and file events, using committed line counts when present', () => {
    const messages = ['item.started', 'item.completed'].flatMap(type => [
      { id: 'a', type: 'tool_call', tool: 'read' },
      { id: 'b', type: 'file_change', changes: [{ path: '/workspace/a.ts', kind: 'add' }] },
    ].map(item => message('json_event', JSON.stringify({ type, item }), 'system')));
    const answer = message('final_answer', 'Saved');
    answer.meta.changes = [{ path: 'a.ts', added: 3, removed: 1 }];
    const entries = rows({ messages: [...messages, answer] });
    expect(entries.map(e => e.kind)).toEqual(['tool', 'changes', 'final', 'details']);
    expect(html(entries)).toMatch(/a.ts.*\+3.*−1/);
  });

  it('renders links and inline code, separates shared memory and keeps its content', () => {
    const text = 'Use `code` and [docs](https://example.org) or [a.ts](/workspace/a.ts).\n[BLACKBOARD key="schema" category="contract"]v2[/BLACKBOARD]';
    const entries = rows({ messages: [message('final_answer', text)] });
    const output = html(entries);
    expect(output).toContain('<code>code</code>');
    expect(output).toContain('href="https://example.org"');
    expect(output).toContain('title="/workspace/a.ts"');
    expect(output).toContain('Shared contract · schema');
    expect(output).toContain('v2');
    expect(output + conversationText(entries)).not.toContain('[BLACKBOARD');
  });

  it('preserves both ends of long replies with an expansion control', () => {
    const text = 'START ' + 'x'.repeat(17000) + ' END';
    const entries = rows({ messages: [message('final_answer', text)] });
    expect(html(entries)).toContain(text);
    expect(html(entries)).toContain('Show full message');
    expect(conversationText(entries)).toContain(text);
  });
});

describe('recovery, tool wrappers and provider edge cases', () => {
  it('labels interruptions and retries in chronological order', () => {
    const result = rows({
      attempts: [{ ...run, status: 'interrupted' }, { ...run, id: 'r2', attemptNumber: 2 }],
      messages: [{ ...message('event', 'Retry started', 'system'), runId: 'r2' }],
    });
    expect(result.filter(row => row.kind === 'event').map(row => row.text))
      .toEqual(['Attempt 1 interrupted', 'Resumed after interruption · Attempt 2']);
  });

  it('keeps empty Codex exec wrappers only in diagnostics', () => {
    const payload = '{"type":"item.completed","item":{"id":"item_1","type":"tool_call","tool":"exec"}}';
    const result = rows({ messages: [message('json_event', payload, 'system'), message('tool_call', 'Bash')] });
    expect(result.filter(row => row.kind === 'tool')).toHaveLength(1);
    expect(result.find(row => row.kind === 'details')?.diagnostics?.[0]?.content).toBe(payload);
  });

  it('hides an incomplete announcement while streaming and removes a redundant heading', () => {
    const pending = rows({ messages: [message('stream_text', 'Hello [BLACKBOARD key="v"]draft')] });
    expect(html(pending)).not.toContain('BLACKBOARD');
    const done = rows({ messages: [message('final_answer', 'Hello\n**Blackboard contract**\n[BLACKBOARD key="v"]2[/BLACKBOARD]')] });
    expect(html(done)).not.toContain('Blackboard contract');
    expect(html(done)).toContain('Shared decision · v');
  });
});

it('hides a Claude contract at every chunk boundary, including the split before the equals sign', () => {
  const contract = '[BLACKBOARD key="shipping_fee" category="contract"]Free when cents >= 5000.[/BLACKBOARD]';
  for (let n = 1; n < contract.length; n++) {
    const partial = 'Ready.\n' + contract.slice(0, n);
    expect(splitAnnouncements(partial, true)).toEqual({ text: 'Ready.', entries: [] });
    expect(conversationText([{ id: 'm', kind: 'text', text: partial }])).toBe('[Assistant] Ready.');
  }
  expect(splitAnnouncements('Ready.\n' + contract, true).entries[0]?.value).toBe('Free when cents >= 5000.');
  expect(splitAnnouncements('See [docs](https://example.org)', true).text).toContain('[docs]');
});

it('moves a contract heading with its block and preserves the text that follows it', () => {
  const reply = 'Done.\n\n**BLACKBOARD contract:**\n[BLACKBOARD key="fee"]350[/BLACKBOARD]\n\n**Decision:** Validate.';
  const { entries, text } = splitAnnouncements(reply);
  expect(text).not.toContain('BLACKBOARD');
  expect(text).toContain('**Decision:** Validate.');
  expect(entries[0]?.value).toBe('350');
});

describe('Claude quota failures', () => {
  const quota = "You've hit your 5-hour limit · resets 12pm (UTC)";
  const assistant = JSON.stringify({ type: 'assistant', error: 'rate_limit',
    message: { content: [{ type: 'text', text: quota }] } });
  const stdout = assistant + '\n' + JSON.stringify({ type: 'result', is_error: true, result: quota });
  const failed = { ...run, model: 'claude:sonnet', provider: 'claude', status: 'failed', stdout, exitCode: 1 };

  it('does not stream a provider error as an answer and retains the failure reason', () => {
    const state = createIncrementalConversationState('r1');
    ingestStdoutConversationChunk(state, stdout + '\n');
    expect([...state.drafts.values()].filter(d => d.role === 'assistant')).toEqual([]);
    expect(parseCliOutput(assistant, true).content).toBe('');
    expect(parseCliOutput(stdout, true).content).toBe('');
    expect(parseCliOutput(stdout)).toMatchObject({ content: quota, isError: true });
  });

  it('reclassifies a historical quota draft once, preserving real progress and the failover answer', () => {
    const entries = rows({ attempts: [failed, { ...run, id: 'r2', attemptNumber: 2, parsedOutput: 'Ready' }],
      messages: [message('stream_text', 'Reading'), { ...message('stream_text', quota), id: 'limit' }] });
    expect(entries.filter(e => e.kind === 'error').map(e => e.text)).toEqual([quota]);
    expect(conversationText(entries)).toBe('[Assistant] Reading\n\n[Assistant] Ready');
    expect(html(entries)).toContain('role="alert"');
  });

  it('preserves legitimate discussion of a quota in a successful response', () => {
    const entries = rows({ attempts: [{ ...failed, status: 'completed', stdout: '', exitCode: 0 }],
      messages: [message('final_answer', quota)] });
    expect(conversationText(entries)).toBe('[Assistant] ' + quota);
  });
});

it('keeps Claude text blocks around thinking telemetry in a single message and copies the result once', () => {
  const state = createIncrementalConversationState('r1');
  const delta = (text: string) => ({ type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
  const stdout = [delta('First'), { type: 'system', subtype: 'thinking_tokens' }, delta('Correction')]
    .map(event => JSON.stringify(event)).join('\n') + '\n';
  ingestStdoutConversationChunk(state, stdout);
  expect([...state.drafts.values()].filter(d => d.role === 'assistant')).toHaveLength(1);
  const entries = rows({ attempts: [{ ...run, provider: 'claude', model: 'claude:sonnet' }],
    messages: [message('stream_text', 'First'), message('final_answer', 'First\n\nCorrection')] });
  expect(conversationText(entries)).toBe('[Assistant] First\n\nCorrection');
});
