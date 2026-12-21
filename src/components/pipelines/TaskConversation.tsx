import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Agent } from '@/types';
import { CrewAvatar } from '@/components/atoms/CrewAvatar';
import { formatCost } from '@/lib/utils';
import { splitAnnouncements, type ChatEntry } from '@/lib/task-conversation';
import { ToolUseBlockView, parseSpawnBlock, SpawnTasksView } from './ConversationView';
import { TaskIcon } from './TaskIcon';

export function CopyText({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(''), 1600);
    return () => window.clearTimeout(timer);
  }, [status]);
  return (
    <button type="button" title={label} aria-label={label}
      className="ml-auto inline-flex min-h-[36px] items-center gap-1.5 rounded-lg px-2 text-xs text-zinc-400 hover:bg-white/5 hover:text-white"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setStatus('Copied');
        } catch {
          setStatus('Copy failed');
        }
      }}>
      <TaskIcon name={status === 'Copied' ? 'check' : 'copy'} />
      <span aria-live="polite">{status || label}</span>
    </button>
  );
}

export function MarkdownOutput({ content }: { content: string }) {
  return (
    <div className="min-w-0 space-y-2 overflow-x-auto text-sm leading-6 text-zinc-200 [overflow-wrap:anywhere] [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_code]:font-mono [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-surface-2 [&_pre]:p-3 [&_code]:text-amber-200 [&_h1]:text-base [&_h2]:text-sm [&_h3]:text-sm [&_a]:text-sky-300 [&_a]:underline [&_table]:text-sm [&_td]:border [&_td]:border-white/15 [&_td]:p-2 [&_th]:p-2">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
        a: ({ href, children }) => href?.startsWith('/workspace/')
          ? <code title={href}>{children}</code>
          : <a href={href} target="_blank" rel="noreferrer">{children}</a>,
        img: ({ alt, src }) => <a href={src} target="_blank" rel="noreferrer">{alt || 'View image'}</a>,
      }}>{content}</ReactMarkdown>
    </div>
  );
}

function AssistantText({ content }: { content: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = content.length > 16000;
  return (
    <>
      <div className={long && !expanded ? 'max-h-96 overflow-y-auto' : undefined}>
        <MarkdownOutput content={content} />
      </div>
      {long && <button type="button" className="mt-2 py-2 text-sm text-amber-300" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? 'Collapse message' : 'Show full message'}</button>}
    </>
  );
}

function AttemptDetails({ row }: { row: ChatEntry }) {
  const [open, setOpen] = useState(false);
  const run = row.run;
  if (!run) return null;
  return (
    <details className="text-xs text-zinc-400" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="w-fit cursor-pointer py-2 hover:text-white">Attempt {run.attemptNumber} details</summary>
      {open && <>
        <div className="flex flex-wrap gap-x-3 gap-y-1 py-1 font-mono">
          <span>{run.status}</span><span>{run.agentId}</span><span>{run.model}</span>
          {run.exitCode != null && <span>exit {run.exitCode}</span>}
          {run.durationMs != null && <span>{(run.durationMs / 1000).toFixed(1)}s</span>}
          {run.tokens != null && <span>{run.tokens.toLocaleString()} tokens</span>}
          {run.costUsd != null && <span>{formatCost(run.costUsd)} {run.pricingSource}</span>}
          {run.providerSessionId && <span>session {run.providerSessionId.slice(0, 8)}</span>}
          {run.startedAt && <span>{new Date(run.startedAt).toLocaleString()}</span>}
        </div>
        {!!row.diagnostics?.length && <details>
          <summary className="cursor-pointer py-2">Diagnostics ({row.diagnostics.length})</summary>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-black/25 p-3">
            {row.diagnostics.map(m => m.messageType === 'session_init'
              ? JSON.stringify(m.meta, null, 2) : m.content).join('\n\n')}
          </pre>
        </details>}
        {(run.stdout || run.stderr) && <details>
          <summary className="cursor-pointer py-2">Raw output</summary>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap">{[run.stdout, run.stderr].filter(Boolean).join('\n')}</pre>
          <CopyText text={[run.stdout, run.stderr].filter(Boolean).join('\n')} label="Copy raw output" />
        </details>}
      </>}
    </details>
  );
}

export function ChatMessage({ row, agent, agentId }: { row: ChatEntry; agent?: Agent; agentId: string }) {
  const { kind, text, run, meta = {} } = row;
  if (kind === 'details') return <AttemptDetails row={row} />;
  if (kind === 'user') return (
    <div className="flex justify-end">
      <div className="max-w-[88%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-surface-3 px-4 py-3 text-sm leading-6 text-text-primary">
        <span className="sr-only">You</span>{text}
      </div>
    </div>
  );
  if (kind === 'error') return (
    <div role="alert" className="rounded-xl border border-rose-400/25 bg-rose-400/5 px-3 py-2 text-sm text-rose-200">
      <div className="mb-1 flex items-center gap-2 font-medium"><TaskIcon name="alert" />
        Execution error{run && ' · Attempt ' + run.attemptNumber}
      </div>
      <p className="whitespace-pre-wrap">{text}</p>
    </div>
  );
  if (kind === 'event') return (
    <div className="flex items-center justify-center gap-2 py-1 text-xs text-zinc-400 before:h-px before:flex-1 before:bg-white/10 after:h-px after:flex-1 after:bg-white/10">
      <TaskIcon name="retry" className="size-3.5 shrink-0" />{text}
    </div>
  );
  if (kind === 'tool') {
    const name = String(meta.toolName ?? 'Tool');
    const input = meta.input && typeof meta.input === 'object' ? meta.input as Record<string, unknown> : {};
    const command = meta.summary && meta.summary !== name ? meta.summary : input.file_path ?? input.path ?? input.command;
    const summary = typeof command === 'string'
      ? command.replace(/^\/[^ ]*\/bash -lc (['"])([\s\S]*)\1$/, '$2').replace(/^cd \/workspace && /, '')
      : undefined;
    return <ToolUseBlockView toolName={name} input={input} summary={summary}
      result={meta.resultContent || meta.isError ? { type: 'tool_result', toolId: row.id,
        content: String(meta.resultContent ?? ''), isError: !!meta.isError } : undefined} />;
  }
  if (kind === 'changes') return (
    <div className="space-y-1 rounded-xl border border-white/10 px-3 py-2 text-xs">
      <p className="mb-2 text-zinc-400">File changes</p>
      {row.files?.map(file => <div key={file.path} className="flex items-center gap-2 font-mono">
        <TaskIcon name="brief" className="size-4 shrink-0 text-zinc-400" />
        <span className="min-w-0 flex-1 text-zinc-200">{file.path}</span>
        {file.added != null && <span className="text-emerald-300">+{file.added}</span>}
        {file.removed != null && <span className="text-rose-300">−{file.removed}</span>}
        {file.added == null && <span className="text-zinc-400">{file.kind}</span>}
      </div>)}
    </div>
  );

  const spawn = parseSpawnBlock(text);
  const { text: body, entries } = splitAnnouncements(spawn?.rest ?? text, kind === 'text');
  return (
    <article className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-zinc-300">
        <CrewAvatar seed={agent?.avatarSeed || agent?.name || agentId} size="xs" />
        <span>{agent?.name ?? agentId}</span>
        {run?.model && <span className="font-normal text-zinc-400">{run.model}</span>}
        {kind === 'final' && (
          <>
            <span className="inline-flex items-center gap-1 text-emerald-300"><TaskIcon name="check" />Final answer</span>
            {body && <CopyText label="Copy answer" text={body} />}
          </>
        )}
      </div>
      {body && <AssistantText content={body} />}
      {spawn && <SpawnTasksView items={spawn.items} />}
      {entries.map((e, i) => (
        <details key={i} className="rounded-xl border border-white/10 px-3 py-2 text-sm">
          <summary className="cursor-pointer text-zinc-300">Shared {e.category} · {e.key}</summary>
          <MarkdownOutput content={e.value} />
        </details>
      ))}
    </article>
  );
}
