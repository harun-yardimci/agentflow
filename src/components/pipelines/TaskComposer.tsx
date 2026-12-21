import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn, toErrorMessage } from '@/lib/utils';
import { TaskIcon } from './TaskIcon';

type Mode = 'steer' | 'send' | 'retry';
interface TaskComposerProps {
  mode: Mode;
  agentName: string;
  model: string;
  attachments?: ReactNode;
  uploading: boolean;
  onAttach: (files: File[]) => void;
  onSettings: () => void;
  onStop?: () => void;
  onSubmit: (text: string) => Promise<boolean>;
}

export function TaskComposer({
  mode, agentName, model, attachments, uploading, onAttach, onSettings, onStop, onSubmit,
}: TaskComposerProps) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const live = mode === 'steer';
  const retry = mode === 'retry';
  const action = live ? 'Steer' : retry ? 'Retry' : 'Send';
  const prompt = live ? 'Redirect the current run…' : retry ? 'Add guidance before retrying (optional)…' : `Message ${agentName}…`;
  const disabled = sending || uploading || (!retry && !draft.trim());

  useEffect(() => {
    const input = field.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
  }, [draft]);

  async function send() {
    if (pending.current || disabled) return;
    pending.current = true;
    setSending(true);
    setError(null);
    try {
      if (await onSubmit(draft.trim())) {
        setDraft('');
      } else {
        setError('Message not sent. Your draft is still here.');
      }
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      pending.current = false;
      setSending(false);
      field.current?.focus();
    }
  }

  return (
    <div className="max-h-[48dvh] shrink-0 overflow-y-auto px-3 pb-3 pt-2 sm:px-6 sm:pb-5">
      <div className="mx-auto max-w-[800px]">
        {error && <p role="alert" className="mb-2 break-words text-sm text-rose-300">{error}</p>}
        <div className="rounded-2xl border border-zinc-500 bg-surface-2 px-2.5 pb-2.5 pt-3 focus-within:border-amber-400">
          {attachments && <div className="mb-2 flex max-h-20 flex-wrap gap-1 overflow-y-auto px-1">{attachments}</div>}
          <textarea
            ref={field}
            aria-label={live ? 'Steering instruction' : retry ? 'Retry guidance' : 'Follow-up message'}
            aria-describedby="composer-hint"
            className="font-ui block max-h-[min(22dvh,160px)] min-h-[48px] w-full resize-none bg-transparent px-1.5 text-base leading-6 text-text-primary placeholder:text-zinc-400 focus:outline-none sm:text-sm"
            rows={2}
            readOnly={sending}
            placeholder={prompt}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
              if (mode !== 'send' && !event.metaKey && !event.ctrlKey) return;
              event.preventDefault();
              if (!event.repeat) void send();
            }}
          />
          <div className="mt-2 flex items-center gap-1.5">
            {!live && (
              <>
                <input type="file" hidden multiple ref={picker} onChange={event => {
                  if (event.target.files?.length) onAttach(Array.from(event.target.files));
                  event.target.value = '';
                }} />
                <button className="grid size-[44px] shrink-0 place-items-center rounded-full text-zinc-300 hover:bg-surface-4 hover:text-white"
                  aria-label="Attach files to task" title="Attach files to task" type="button" disabled={sending}
                  onClick={() => picker.current?.click()}>
                  <TaskIcon name="attach" className="size-[18px]" />
                </button>
              </>
            )}
            <button type="button" aria-label={live ? model : `Change agent or model, currently ${model}`} title={live ? model : 'Change agent or model'} disabled={live || sending}
              className="flex min-h-[40px] min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-xs text-zinc-300 enabled:hover:bg-surface-3"
              onClick={onSettings}>
              <span className="truncate">{model}</span>
              {!live && <TaskIcon name="settings" className="size-[14px] shrink-0" />}
            </button>
            <div className="flex-1" />
            {live && onStop && (
              <button type="button" onClick={onStop} disabled={sending}
                className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-lg px-1.5 text-xs text-rose-300 hover:bg-rose-400/10">
                <TaskIcon name="stop" /> Stop
              </button>
            )}
            <button type="button" disabled={disabled} aria-label={action} title={action} aria-busy={sending}
              className={cn('inline-flex h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-full bg-amber-400 text-sm font-semibold text-zinc-950 enabled:hover:bg-amber-300 disabled:bg-zinc-700 disabled:text-zinc-300',
                mode === 'send' ? 'w-[44px]' : 'px-3')}
              onClick={() => void send()}>
              {sending ? <span className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" /> : <TaskIcon name={mode} className="size-5" />}
              {mode !== 'send' && action}
            </button>
          </div>
        </div>
        <p id="composer-hint" className="mt-2 text-center text-xs text-zinc-400">
          {live ? 'Steering interrupts this run and keeps its changes.' : retry ? 'Retry uses the current workspace.' : 'Enter to send · Shift + Enter for a new line'}
          {mode !== 'send' && <span className="ml-2 hidden sm:inline">Ctrl / ⌘ + Enter</span>}
        </p>
      </div>
    </div>
  );
}
