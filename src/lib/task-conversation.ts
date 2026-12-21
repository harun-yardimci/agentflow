import type { ConversationMessage, ExecutionRun } from '@/types';
import { parseCliOutput } from './output-parser';

export interface FileChange {
  path: string;
  added?: number | null;
  removed?: number | null;
  kind?: string;
}

export function splitAnnouncements(content: string, streaming = false) {
  const entries: { key: string; category: string; value: string }[] = [];
  const text = content.replace(/(?:^(?:#+ +)?\*{0,2}Blackboard(?: contract)?[:*]*[ \t]*\r?\n(?:\r?\n)?)?\[BLACKBOARD\s+([^\]]+)\]([\s\S]*?)\[\/BLACKBOARD\]/gim,
    (block, attrs: string, value: string) => {
      const key = attrs.match(/\bkey=["']([^"']+)["']/i)?.[1];
      if (!key || !value.trim()) return block;
      const category = attrs.match(/\bcategory=["']([^"']+)["']/i)?.[1] ?? 'decision';
      entries.push({ key, category, value: value.trim() });
      return '';
    });
  // Do not flash partially streamed protocol markers or leave a dangling heading.
  let body = text.trim();
  if (streaming) {
    const start = body.search(/\[BLACKBOARD(?:\s|$)/i);
    if (start >= 0) body = body.slice(0, start).trimEnd();
    const bracket = body.lastIndexOf('[');
    if (bracket >= 0 && '[BLACKBOARD'.startsWith(body.slice(bracket).toUpperCase())) {
      body = body.slice(0, bracket).trimEnd();
    }
  }
  return { text: body, entries };
}

export interface ChatEntry {
  id: string;
  kind: 'user' | 'text' | 'final' | 'event' | 'error' | 'tool' | 'changes' | 'details';
  text: string;
  run?: ExecutionRun;
  meta?: Record<string, unknown>;
  files?: FileChange[];
  diagnostics?: ConversationMessage[];
}

export interface ChatSource {
  messages: ConversationMessage[];
  attempts: ExecutionRun[];
  latest: boolean;
  running: boolean;
  live?: { runId?: string; stream?: string } | null;
  fallback?: string;
  prompt?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function fileList(raw: unknown): FileChange[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(value => {
    const { path, kind, added, removed } = asRecord(value);
    if (typeof path !== 'string') return [];
    return [{
      path, kind: typeof kind === 'string' ? kind : undefined,
      added: typeof added === 'number' ? added : null,
      removed: typeof removed === 'number' ? removed : null,
    }];
  });
}

// Old Codex runs saved all agent messages together. Read the CLI answer without
// rewriting history or splitting on arbitrary paragraph boundaries.
function answerText(run: ExecutionRun, saved: string) {
  const provider = run.provider || run.model?.split(':')[0];
  if (!run.stdout || (provider !== 'codex' && provider !== 'gemini')) return saved;
  const parsed = parseCliOutput(run.stdout);
  if (!parsed.wasJson || parsed.isError || !parsed.content) return saved;
  if (!saved || saved.endsWith(parsed.content) || provider === 'gemini') return parsed.content;
  return saved;
}

function attemptEntries(run: ExecutionRun, messages: ConversationMessage[], live?: string): ChatEntry[] {
  const rows: ChatEntry[] = [];
  const diagnostics: ConversationMessage[] = [];
  const tools = new Map<string, ChatEntry>();
  const changes = new Map<string, FileChange>();
  const complete = run.status === 'completed';
  const interrupted = run.status === 'interrupted';
  // Older Claude transcripts saved the provider's failure as a stream draft.
  // Match the reported error exactly so earlier progress remains visible.
  const claude = (run.provider || run.model?.split(':')[0]) === 'claude';
  const failedClaude = run.status === 'failed' && claude;
  const parsed = failedClaude && !run.error ? parseCliOutput(run.stdout) : null;
  const failure = run.error || (parsed?.isError ? parsed.content : '');
  let final: ChatEntry | undefined;
  if (interrupted && !messages.some(m => m.messageType === 'event' && /interrupt/i.test(m.content))) {
    rows.push({ kind: 'event', id: run.id + '-interrupted', text: 'Attempt ' + run.attemptNumber + ' interrupted', run });
  }
  for (const message of messages) {
    const { id, messageType, content: text, meta } = message;
    if (message.role === 'user') {
      rows.push({ id, text, kind: 'user', run });
    } else if (failedClaude && messageType === 'stream_text' && failure && text.trim() === failure.trim()) {
      diagnostics.push(message);
    } else if (messageType === 'final_answer') {
      final = { id, text: answerText(run, text), kind: 'final', run };
      for (const f of fileList(meta.changes)) changes.set(f.path, f);
    } else if (messageType === 'tool_call') {
      rows.push({ id, text, kind: 'tool', meta, run });
    } else if (messageType === 'json_event') {
      diagnostics.push(message);
      try {
        const event = asRecord(JSON.parse(text));
        const item = asRecord(event.item);
        if (event.type !== 'item.started' && event.type !== 'item.completed') continue;
        if (item.type === 'file_change') {
          for (const file of fileList(item.changes)) {
            const path = file.path.replace(/^\/workspace\//, '');
            if (changes.get(path)?.added == null) changes.set(path, { ...file, path });
          }
        } else if (item.type === 'tool_call') {
          // Codex wraps command_execution and file_change in a bare exec event.
          if (item.tool === 'exec' && !item.input && !item.output) continue;
          const tool = asRecord(item.tool);
          const key = String(item.id ?? id);
          const name = typeof item.tool === 'string' ? item.tool : String(tool.name ?? tool.type ?? 'Tool');
          const entry: ChatEntry = { id, run, kind: 'tool', text: name,
            meta: { toolName: name, input: item.input ?? tool, resultContent: item.output, isError: item.status === 'failed' } };
          const previous = tools.get(key);
          if (previous) previous.meta = entry.meta;
          else {
            rows.push(entry);
            tools.set(key, entry);
          }
        }
      } catch { /* Retain malformed events in diagnostics. */ }
    } else if (['session_init', 'raw_stdout', 'raw_stderr'].includes(messageType)) {
      diagnostics.push(message);
    } else if (message.role === 'system' || messageType === 'error') {
      rows.push({ id, text, run, kind: messageType === 'error' ? 'error' : 'event' });
    } else {
      rows.push({ id, text, run, kind: 'text' });
    }
  }

  const lastText = rows.filter(row => row.kind === 'text').pop();
  if (run.status === 'failed' && !rows.some(row => row.kind === 'error')) {
    rows.push({ id: run.id + '-error', kind: 'error', text: failure || 'Execution failed. See attempt details.', run });
  }
  if (!final && complete) {
    const saved = run.parsedOutput || parseCliOutput(run.stdout).content;
    if (saved) {
      const text = answerText(run, saved);
      const draft = lastText?.text.trim() === text.trim() ? lastText : undefined;
      if (draft) rows.splice(rows.indexOf(draft), 1);
      final = { id: draft?.id ?? run.id + '-answer', text, kind: 'final', run };
    }
  }
  if (!final && live && run.status === 'running') {
    // Polls can arrive out of order. A stream may extend the last draft, but
    // never append a second copy or replace newer structured messages.
    if (!lastText) rows.push({ id: run.id + '-live', text: live, kind: 'text', run });
    else if (live.startsWith(lastText.text)) lastText.text = live;
  }
  // Older Claude runs split a single message around thinking telemetry. The
  // result already includes these paragraphs. Never merge across a tool call.
  if (claude && final) {
    let start = rows.length;
    while (start > 0 && rows[start - 1]?.kind === 'text') start--;
    const draft = rows.slice(start).map(row => row.text.trim()).join('\n\n');
    if (draft && (final.text === draft || final.text.startsWith(draft + '\n\n'))) rows.splice(start);
  }
  if (changes.size) rows.push({ id: run.id + '-files', text: '', kind: 'changes', files: [...changes.values()], run });
  if (final) rows.push(final);
  rows.push({ id: run.id + '-details', text: '', kind: 'details', diagnostics, run });
  return rows;
}

export function buildConversation({ messages, attempts, latest, running, live, fallback, prompt }: ChatSource) {
  const rows: ChatEntry[] = [];
  if (prompt && messages[0]?.role !== 'user') rows.push({ id: 'prompt', kind: 'user', text: prompt });
  const byRun = new Map<string, ConversationMessage[]>();
  for (const run of attempts) byRun.set(run.id, []);
  for (const m of messages) {
    if (m.runId && byRun.has(m.runId)) byRun.get(m.runId)!.push(m);
  }
  for (const [index, run] of attempts.entries()) {
    const stream = latest && running && live?.runId === run.id ? live.stream : undefined;
    const entries = attemptEntries(run, byRun.get(run.id)!, stream);
    if (attempts[index - 1]?.status === 'interrupted') {
      const retry = entries.find(row => row.kind === 'event' && /retry started/i.test(row.text));
      const text = 'Resumed after interruption · Attempt ' + run.attemptNumber;
      if (retry) retry.text = text;
      else rows.push({ id: run.id + '-resumed', kind: 'event', run, text });
    }
    rows.push(...entries);
  }
  for (const m of messages) {
    if (m.runId && byRun.has(m.runId)) continue;
    if (['raw_stderr', 'raw_stdout', 'session_init', 'json_event'].includes(m.messageType)) continue;
    const kind = m.role === 'user' ? 'user' : m.messageType === 'error' ? 'error'
      : m.role === 'system' ? 'event' : m.messageType === 'final_answer' ? 'final' : 'text';
    rows.push({ id: m.id, kind, text: m.content });
  }
  if (latest && !running && fallback && !attempts.length && !messages.length) {
    rows.push({ id: 'fallback', kind: 'final', text: fallback });
  }
  return rows;
}

export function conversationText(rows: ChatEntry[]): string {
  return rows.flatMap(row => {
    if (row.kind === 'user') return ['[You] ' + row.text];
    if (row.kind !== 'text' && row.kind !== 'final') return [];
    const { text, entries } = splitAnnouncements(row.text, row.kind === 'text');
    return ['[Assistant] ' + [text, ...entries.map(e => e.key + ' — ' + e.value)].filter(Boolean).join('\n')];
  }).join('\n\n');
}
