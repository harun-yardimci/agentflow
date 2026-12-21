import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChatMessage, CopyText, MarkdownOutput } from './TaskConversation';
import { buildConversation, conversationText } from '@/lib/task-conversation';
import type { Agent, ApprovalMode, Attachment, ControlRequest, ConversationMessage, DependencyCondition, ExecutionRun, ModelKey, Task, TaskCycle, TaskPriority, TaskStatus } from '@/types';
import { APPROVAL_MODES, PRESET_TAGS, PRIORITIES } from '@/constants';
import { getTagColor } from '@/constants';
import { useModels } from '@/context/ModelContext';
import { parseCliOutput } from '@/lib/output-parser';
import { cn, formatCost, formatStatus, mkId, statusToTone, toErrorMessage } from '@/lib/utils';
import * as api from '@/lib/api';
import { CrewAvatar } from '@/components/atoms/CrewAvatar';
import { ModelSelector } from '@/components/atoms/ModelSelector';
import { TaskComposer } from './TaskComposer';
import { TaskIcon } from './TaskIcon';
import { QuestionBanner } from './QuestionBanner';
import { TaskVerificationPanel } from '@/components/factory/TaskVerificationPanel';
import { TaskCheckpointsPanel } from '@/components/factory/TaskCheckpointsPanel';
import { TaskLiveSteerPanel } from '@/components/factory/TaskLiveSteerPanel';
import {
  StreamKineticGlyph,
  inferKineticKind,
} from '@/components/factory/StreamKineticGlyph';
import {
  type PendingTaskAttachmentUpload,
  formatAttachmentSize,
  getAttachmentVisualType,
} from './TaskAttachmentSection';
import {
  Badge,
  Button,
  Input,
  Modal,
  Select,
  StatusDot,
  Textarea,
} from '@/components/ui';

/* ─── Helpers ─── */

interface ExecutionOutput {
  taskId: string;
  runId?: string;
  status?: string;
  stream?: string;
  stdout?: string;
  stderr?: string;
  tokens?: number;
  durationMs?: number;
  attempt?: number;
}

function mergeExecutionOutput(
  previous: ExecutionOutput | null,
  next: ExecutionOutput,
): ExecutionOutput {
  if (!previous) {
    return next;
  }

  const sameRun = previous.runId && next.runId && previous.runId === next.runId;
  if (!sameRun) {
    return next;
  }

  return {
    ...previous,
    ...next,
    stream: next.stream || previous.stream,
    stdout: next.stdout || previous.stdout,
    stderr: next.stderr || previous.stderr,
  };
}

function priorityToTone(priority: TaskPriority | null): 'neutral' | 'warning' | 'error' | 'info' {
  if (priority === 'urgent') return 'error';
  if (priority === 'high') return 'warning';
  if (priority === 'medium') return 'info';
  return 'neutral';
}

function formatApproval(mode: string): string {
  return mode.replace(/_/g, ' ');
}

function formatDepCondition(cond: DependencyCondition): string {
  if (cond.type === 'status') return 'if succeeded';
  if (cond.type === 'contains') return `if contains '${cond.value}'`;
  if (cond.type === 'not_contains') return `if not contains '${cond.value}'`;
  if (cond.type === 'regex') return `if matches /${cond.value}/`;
  return '';
}

function statusToBadgeTone(status: string): 'error' | 'info' | 'neutral' | 'success' | 'warning' {
  const tone = statusToTone(status);
  if (tone === 'active') return 'info';
  if (tone === 'idle') return 'neutral';
  return tone;
}

function getWorkspaceModeLabel(task: Task): string {
  if (task.useWorktree === false) {
    return 'Shared workspace';
  }

  if (
    (task.taskType === 'spawned' || task.taskType === 'system') &&
    task.sourceTaskId
  ) {
    return 'Follow-up';
  }

  return 'Isolated';
}

function getStartsFromLabel(task: Task): string {
  if (task.branch) {
    return task.branch;
  }

  if (task.dependsOn.length > 0) {
    return 'auto from dependencies';
  }

  return 'pipeline default';
}

function getWorktreeStatusLabel(worktreeStatus: string | null): string {
  if (worktreeStatus === 'merged') return 'Finalized';
  if (worktreeStatus === 'merged_with_parent') return 'Merged with parent task';
  if (worktreeStatus === 'cleaned') return 'Workspace cleaned';
  if (worktreeStatus === 'cleaned_missing_path') return 'Workspace metadata cleaned';
  if (worktreeStatus === 'archived_with_parent') return 'Archived with parent task';
  if (worktreeStatus === 'blocked_by_conflict') return 'Conflict needs fix';
  if (worktreeStatus === 'cleanup_blocked_dirty') return 'Cleanup blocked (dirty worktree)';
  if (worktreeStatus === 'ready_for_review') return 'Needs review';
  if (worktreeStatus === 'inherited') return 'Following parent task';
  return 'No workspace state';
}

function isWaitingOnParentReview(
  taskType: Task['taskType'],
  sourceTaskId: string | null,
  sourceTaskStatus: TaskStatus | null | undefined,
  worktreeStatus: string | null,
): boolean {
  return (
    (taskType === 'spawned' || taskType === 'system') &&
    !!sourceTaskId &&
    sourceTaskStatus === 'completed' &&
    worktreeStatus === 'ready_for_review'
  );
}

const EDITABLE_START_SOURCE_STATUSES: TaskStatus[] = ['queued', 'blocked'];

function canEditStartSource(status: TaskStatus): boolean {
  return EDITABLE_START_SOURCE_STATUSES.includes(status);
}

/* ─── MarkdownTextarea: edit / preview toggle ─── */

function MarkdownTextarea({
  value,
  onChange,
  onBlur,
  disabled,
  rows,
  label,
  toolbar,
}: {
  value: string;
  onChange: (v: string) => void;
  onBlur?: () => void;
  disabled?: boolean;
  rows: number;
  label: string;
  toolbar?: React.ReactNode;
}) {
  const [preview, setPreview] = useState(false);

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-500 bg-surface-2 focus-within:border-amber-400">
      {preview ? (
        <div className="min-h-[120px] bg-[#06070b] p-3">
          {value.trim() ? (
            <MarkdownOutput content={value} />
          ) : (
            <p className="text-xs text-zinc-500 italic">No content</p>
          )}
        </div>
      ) : (
        <Textarea
          aria-label={label}
          className="font-ui rounded-none border-0 bg-transparent text-base leading-6 focus:ring-0 sm:text-sm"
          disabled={disabled}
          onBlur={onBlur}
          onChange={(e) => onChange(e.target.value)}
          rows={rows}
          value={value}
        />
      )}
      <div className="flex min-h-[32px] flex-wrap items-center gap-1.5 border-t border-white/[0.06] bg-[#08090e] px-2 py-1">
        <button
          className={cn(
            'flex size-9 items-center justify-center rounded transition-colors',
            preview
              ? 'bg-accent-orange/15 text-accent-orange'
              : 'text-text-dim hover:bg-surface-2 hover:text-text-secondary',
          )}
          onClick={() => setPreview((p) => !p)}
          title={preview ? 'Edit' : 'Preview markdown'}
          type="button"
        >
          <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24">
            {preview ? (
              <><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /><path d="m15 5 4 4" /></>
            ) : (
              <><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></>
            )}
          </svg>
        </button>
        {toolbar}
      </div>
    </div>
  );
}

/* ─── Section Header ─── */

function SectionHeader({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <h3
      className="font-mono text-[10px] font-semibold tracking-[0.16em] text-zinc-400 uppercase"
      id={id}
    >
      {children}
    </h3>
  );
}

/* ─── Task Detail with Inline Attachments ─── */

function TaskDetailWithAttachments({
  files, input, isLocked, onBlur, onChange, onUploadFiles,
}: {
  files: React.ReactNode;
  input: string;
  isLocked: boolean;
  onBlur: () => void;
  onChange: (v: string) => void;
  onUploadFiles: (files: File[]) => void;
}) {
  const canManage = !isLocked;
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragOver(false);
      if (!canManage) return;
      const files = e.dataTransfer.files;
      if (files.length > 0) onUploadFiles(Array.from(files));
    },
    [canManage, onUploadFiles],
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      if (canManage) setIsDragOver(true);
    },
    [canManage],
  );


  return (
    <section
      aria-labelledby="task-detail-section"
      className={cn(
        'space-y-2 rounded-md transition-colors',
        isDragOver && 'ring-1 ring-accent-orange/50 bg-accent-orange/5',
      )}
      onDragLeave={() => setIsDragOver(false)}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <SectionHeader id="task-detail-section">Task Details</SectionHeader>

      <MarkdownTextarea
        disabled={isLocked}
        label="Task input"
        onBlur={onBlur}
        onChange={onChange}
        rows={8}
        toolbar={
          <>
            {canManage && (
              <button
                className="flex size-9 items-center justify-center rounded text-zinc-400 transition-colors hover:bg-surface-2 hover:text-text-secondary"
                onClick={() => fileInputRef.current?.click()}
                title="Attach files"
                type="button"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24">
                  <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
              </button>
            )}
            {files}
          </>
        }
        value={input}
      />

      <input
        className="hidden"
        multiple
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onUploadFiles(Array.from(e.target.files));
          }
          e.target.value = '';
        }}
        ref={fileInputRef}
        type="file"
      />
    </section>
  );
}

function AttachmentChip({
  name,
  size,
  mimeType,
  status,
  progress,
  errorMessage,
  onClick,
  onDelete,
  onRetry,
  onDismiss,
}: {
  name: string;
  size: number;
  mimeType?: string;
  status?: 'error' | 'uploading';
  progress?: number;
  errorMessage?: string;
  onClick?: () => void;
  onDelete?: () => void;
  onRetry?: () => void;
  onDismiss?: () => void;
}) {
  const isError = status === 'error';
  const isUploading = status === 'uploading';

  const typeColor = mimeType ? {
    image: 'text-sky-400',
    pdf: 'text-red-400',
    code: 'text-emerald-400',
    file: 'text-text-dim',
  }[getAttachmentVisualType(mimeType)] : 'text-text-dim';

  return (
    <div
      className={cn(
        'group flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-micro transition-colors',
        isError
          ? 'border-accent-red/40 bg-accent-red-bg/40 text-accent-red'
          : isUploading
            ? 'border-border-secondary bg-surface-1 text-text-dim opacity-70'
            : 'border-border-secondary bg-surface-1 text-text-primary hover:bg-surface-2 cursor-pointer',
      )}
      title={isError ? (errorMessage ?? 'Upload failed') : `${name} (${formatAttachmentSize(size)})`}
    >
      {isUploading && (
        <span className="h-3 w-3 shrink-0 animate-spin rounded-full border border-text-dim border-t-accent-orange" />
      )}
      {!isUploading && !isError && (
        <TaskIcon name="attach" className={cn('size-4 shrink-0', typeColor)} />
      )}
      {isError && <span className="shrink-0 text-accent-red">!</span>}

      <button type="button" disabled={!onClick} onClick={onClick} className="max-w-[130px] truncate py-1 text-xs enabled:hover:underline">{name}</button>

      {isError && onRetry && (
        <button
          className="shrink-0 text-accent-red hover:text-accent-red/80 underline"
          onClick={(e) => { e.stopPropagation(); onRetry(); }}
          type="button"
        >
          retry
        </button>
      )}
      {isError && onDismiss && (
        <button
          aria-label={`Dismiss upload error for ${name}`} className="shrink-0 text-accent-red hover:text-accent-red/80"
          onClick={(e) => { e.stopPropagation(); onDismiss(); }}
          type="button"
        >
          <TaskIcon name="close" />
        </button>
      )}
      {!isError && !isUploading && onDelete && (
        <button
          aria-label={`Remove ${name}`} className="grid size-6 shrink-0 place-items-center text-zinc-400 hover:text-rose-300"
          onClick={(e) => { e.stopPropagation(); onDelete(); }}
          type="button"
        >
          <TaskIcon name="close" />
        </button>
      )}
    </div>
  );
}

/* ─── Task Flow View (Sidebar) ─── */

function TaskFlowView({ task, tasks, agents }: { task: Task; tasks: Task[]; agents: Agent[] }) {
  const { getModel } = useModels();

  const upstream = useMemo(() =>
    task.dependsOn
      .map((id) => tasks.find((t) => t.id === id))
      .filter((t): t is Task => t != null),
    [task.dependsOn, tasks],
  );

  const downstream = useMemo(() =>
    tasks.filter((t) => t.dependsOn.includes(task.id)),
    [task.id, tasks],
  );

  const spawned = useMemo(() =>
    tasks.filter((t) => t.sourceTaskId === task.id),
    [task.id, tasks],
  );

  const FlowNode = ({ t, isCurrent }: { t: Task; isCurrent?: boolean }) => {
    const agent = agents.find((a) => a.id === t.agentId);
    const model = getModel(t.model);
    return (
      <div className={`flex items-center gap-2 rounded-lg border px-3 py-2 ${
        isCurrent
          ? 'border-amber-400/45 bg-amber-500/[0.08]'
          : 'border-white/[0.07] bg-[#050609]'
      }`}>
        <StatusDot size="sm" tone={statusToTone(t.status)} />
        <span className="min-w-0 truncate font-mono text-caption text-zinc-100">{t.name}</span>
        {isCurrent && (
          <svg aria-hidden="true" className="ml-auto h-3.5 w-3.5 shrink-0 text-amber-300" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 16 16">
            <path d="M3.5 8.5l3 3 6-7" />
          </svg>
        )}
      </div>
    );
  };

  const FlowSection = ({ title, items, emptyText }: { title: string; items: Task[]; emptyText: string }) => (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="font-mono text-caption font-semibold uppercase tracking-wider text-text-dim">{title}</span>
        <span className="font-mono text-caption text-text-dim">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <p className="text-caption text-text-dim italic">{emptyText}</p>
      ) : (
        <div className="space-y-1">
          {items.map((t) => <FlowNode key={t.id} t={t} />)}
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-3">
      {/* Dependencies with condition badges */}
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <span className="font-mono text-caption font-semibold uppercase tracking-wider text-text-dim">Dependencies</span>
          <span className="font-mono text-caption text-text-dim">{upstream.length}</span>
        </div>
        {upstream.length === 0 ? (
          <p className="text-caption text-text-dim italic">No dependencies</p>
        ) : (
          <div className="space-y-1">
            {upstream.map((t) => {
              const cond = task.dependencyConditions?.[t.id];
              return (
                <div key={t.id} className="space-y-0.5">
                  <FlowNode t={t} />
                  {cond && (
                    <span className="ml-2 inline-block rounded bg-accent-orange/10 px-1.5 py-0.5 font-mono text-micro text-accent-orange">
                      {formatDepCondition(cond)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Current task node */}
      <div className="space-y-1">
        <span className="font-mono text-caption font-semibold uppercase tracking-wider text-text-dim">Current Task</span>
        <FlowNode t={task} isCurrent />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <FlowSection title="Dependents" items={downstream} emptyText="No dependents" />
        <FlowSection title="Spawned" items={spawned} emptyText="No spawned" />
      </div>
    </div>
  );
}

/* ─── Chat Q&A Entry ─── */

function ChatQAEntry({ question: q }: { question: ControlRequest }) {
  const isAsk = q.toolName === 'AskUserQuestion';
  const wasDenied = q.status === 'denied' || q.status === 'denied_sent';
  const wasTimedOut = q.status === 'timed_out';

  let userAnswer: string | null = null;
  if (q.responseJson) {
    try {
      const resp = JSON.parse(q.responseJson) as Record<string, unknown>;
      const updatedInput = resp?.updatedInput as Record<string, unknown> | undefined;
      const answers = updatedInput?.answers as Record<string, string> | undefined;
      if (answers?.['0']) {
        userAnswer = answers['0'];
      } else if (resp?.result) {
        userAnswer = typeof resp.result === 'string' ? resp.result : JSON.stringify(resp.result);
      }
    } catch {
      // ignore
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent-orange/20 font-mono text-caption font-bold text-accent-orange">
          AI
        </div>
        <div className="max-w-[85%] rounded-lg rounded-tl-sm border border-border-secondary bg-surface-2/80 px-3 py-2">
          <p className="text-caption leading-relaxed text-text-primary">
            {q.question ?? `${q.toolName} permission request`}
          </p>
          <span className="mt-1 block font-mono text-caption text-text-dim">
            {isAsk ? 'Question' : q.toolName}
          </span>
        </div>
      </div>

      {userAnswer && (
        <div className="flex justify-end">
          <div className="max-w-[88%] rounded-2xl rounded-br-sm bg-surface-3 px-4 py-3">
            <p className="whitespace-pre-wrap text-sm leading-6 text-text-primary">
              {userAnswer}
            </p>
            <span className="mt-1 block text-right font-mono text-caption text-text-dim">You</span>
          </div>
        </div>
      )}

      {wasDenied && !userAnswer && (
        <div className="flex justify-end">
          <span className="rounded-md bg-accent-red/10 px-2.5 py-1 font-mono text-caption text-accent-red">
            Denied by user
          </span>
        </div>
      )}

      {wasTimedOut && (
        <div className="flex justify-end">
          <span className="rounded-md bg-surface-2 px-2.5 py-1 font-mono text-caption text-text-dim">
            Timed out
          </span>
        </div>
      )}
    </div>
  );
}

/* ─── Execution Run Viewer ─── */

function ExecutionRunViewer({
  agents,
  agentId,
  taskId,
  taskStatus,
  prompt,
  isRunning,
  liveOutput,
  parsedOutput,
}: {
  agents: Agent[];
  agentId: string;
  taskId: string;
  taskStatus: TaskStatus;
  prompt: string;
  isRunning: boolean;
  liveOutput: ExecutionOutput | null;
  parsedOutput?: { content: string } | null;
}) {
  const [cycles, setCycles] = useState<TaskCycle[]>([]);
  const [attempts, setAttempts] = useState<ExecutionRun[]>([]);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [reload, setReload] = useState(0);
  const [runsLoading, setRunsLoading] = useState(true);
  // A null selection follows the latest run as new cycles arrive.
  const [pinnedCycleId, setPinnedCycleId] = useState<string | null>(null);
  const latestCycleId = cycles[cycles.length - 1]?.id ?? null;
  const selectedCycleId = pinnedCycleId && cycles.some(cycle => cycle.id === pinnedCycleId)
    ? pinnedCycleId : latestCycleId;
  const [loadedCycle, setLoadedCycle] = useState<string | null>(null);
  const [allQuestions, setAllQuestions] = useState<ControlRequest[]>([]);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setRunsLoading(true);
    void api.getTaskCycles(taskId).then((nextCycles) => {
      if (cancelled) return;
      setLoadError(false);
      setCycles(nextCycles);
      setRunsLoading(false);
    }).catch(() => {
      if (cancelled) return;
      setLoadError(true);
      setRunsLoading(false);
    });
    return () => { cancelled = true; };
  }, [taskId, taskStatus, liveOutput?.status, reload]);

  useEffect(() => {
    if (!selectedCycleId) {
      setAttempts([]);
      setMessages([]);
      setLoadedCycle(null);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    let loading = false;
    const loadCycleData = async (isBackgroundPoll = false) => {
      if (loading) return;
      loading = true;
      if (!isBackgroundPoll) {
        setRunsLoading(true);
      }
      try {
        const [nextAttempts, nextMessages] = await Promise.all([
          api.getTaskCycleAttempts(taskId, selectedCycleId),
          api.getTaskCycleMessages(taskId, selectedCycleId),
        ]);
        if (!cancelled) {
          setLoadError(false);
          setLoadedCycle(selectedCycleId);
          setAttempts(nextAttempts);
          setMessages(nextMessages);
          if (!isBackgroundPoll) {
            setRunsLoading(false);
          }
        }
      } catch {
        if (!cancelled && !isBackgroundPoll) {
          setLoadError(true);
          setRunsLoading(false);
        }
      } finally {
        loading = false;
      }
    };

    void loadCycleData(false);

    const currentLatestCycleId = cycles[cycles.length - 1]?.id ?? null;
    if (isRunning && selectedCycleId === currentLatestCycleId) {
      timer = setInterval(() => {
        void loadCycleData(true);
      }, 1000);
    }

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [cycles, isRunning, selectedCycleId, taskId]);

  useEffect(() => {
    void api.getTaskQuestions(taskId).then(setAllQuestions).catch(() => {});
  }, [taskId, liveOutput?.status]);

  const selectedCycle = useMemo(
    () => cycles.find((cycle) => cycle.id === selectedCycleId),
    [cycles, selectedCycleId],
  );
  const isViewingLatestCycle = selectedCycleId != null && selectedCycleId === latestCycleId;
  const selectedLoaded = loadedCycle === selectedCycleId;
  const latestAttempt = selectedLoaded ? attempts[attempts.length - 1] : undefined;
  const live = isViewingLatestCycle && latestAttempt && liveOutput?.runId === latestAttempt.id ? liveOutput : null;
  const rows = useMemo(() => {
    if (!selectedLoaded || loadError || (!selectedCycleId && runsLoading)) return [];
    return buildConversation({
      messages, attempts, running: isRunning, latest: !cycles.length || isViewingLatestCycle,
      live, fallback: parsedOutput?.content,
      prompt: isViewingLatestCycle && selectedCycleId === cycles[0]?.id && attempts.length ? prompt : undefined,
    });
  }, [selectedLoaded, loadError, selectedCycleId, runsLoading, messages, attempts, isRunning, cycles,
    isViewingLatestCycle, live, parsedOutput, prompt]);
  const transcript = useMemo(() => conversationText(rows), [rows]);

  const cycleStats = useMemo(() => {
    let tokens = 0;
    let duration = 0;
    if (selectedLoaded) {
      for (const run of attempts) {
        const snapshot = live?.runId === run.id ? live : null;
        tokens += snapshot?.tokens ?? run.tokens ?? 0;
        duration += snapshot?.durationMs ?? run.durationMs ?? 0;
      }
    }
    return { tokens: tokens || null, duration: duration || null };
  }, [attempts, selectedLoaded, live]);

  const followTail = useRef(true);
  useEffect(() => { followTail.current = true; }, [selectedCycleId]);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && followTail.current) el.scrollTop = el.scrollHeight;
  }, [rows]);

  return (
    <section aria-labelledby="execution-section" className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex min-h-[44px] shrink-0 items-center gap-2 overflow-x-auto border-b border-white/[0.06] text-xs whitespace-nowrap text-zinc-400">
        <h3 id="execution-section" className="sr-only">Execution</h3>
        {selectedCycle && <span>Run #{selectedCycle.cycleNumber}</span>}
        {selectedLoaded && attempts.length > 1 && <span>· {attempts.length} attempts</span>}
        {cycleStats.tokens != null && <span>· {cycleStats.tokens.toLocaleString()} tokens</span>}
        {cycleStats.duration != null && <span className="hidden sm:inline">· {(cycleStats.duration / 1000).toFixed(1)}s</span>}
        {transcript && <CopyText key={selectedCycleId} text={transcript} label="Copy chat" />}
      </div>

      {/* Cycle selector — only show when there are multiple task cycles */}
      {cycles.length > 1 && (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto">
          <span className="text-xs text-zinc-400">Run</span>
          {cycles.map((cycle) => {
            const isDone = cycle.status === 'completed';
            const isFail = cycle.status === 'failed' || cycle.status === 'aborted' || cycle.status === 'timeout' || cycle.status === 'restarted';
            return (
              <Button
                className="h-9 min-w-10 px-2 text-xs"
                key={cycle.id}
                onClick={() => setPinnedCycleId(cycle.id === latestCycleId ? null : cycle.id)}
                size="sm"
                variant={cycle.id === selectedCycleId ? 'primary' : 'ghost'}
              >
                #{cycle.cycleNumber}
                {isDone ? ' \u2713' : isFail ? ' \u2717' : ''}
              </Button>
            );
          })}
        </div>
      )}

      {/* Conversation thread */}
      <div
        ref={scrollRef}
        onScroll={event => {
          const el = event.currentTarget;
          followTail.current = el.scrollHeight - el.clientHeight - el.scrollTop < 60;
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 py-3 [overflow-wrap:anywhere]"
      >
        {loadError ? (
          <div className="flex flex-wrap items-center gap-3 text-sm text-zinc-300" role="alert">
            Couldn’t load the conversation.
            <button className="text-amber-300 underline" type="button" onClick={() => setReload(n => n + 1)}>Try again</button>
          </div>
        ) : !selectedLoaded || (runsLoading && !selectedCycle) ? (
          <div className="flex items-center gap-2 py-2">
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-text-dim border-t-accent-orange" />
            <span className="font-mono text-caption text-text-dim">Loading output...</span>
          </div>
        ) : rows.length > 0 || (isRunning && isViewingLatestCycle) ? (
          <div className="space-y-3">
            {rows.map(row => {
              const author = row.run?.agentId ?? agentId;
              return (
                <div key={row.id}>
                  <ChatMessage row={row} agentId={author} agent={agents.find(agent => agent.id === author)} />
                  {row.kind === 'details' && allQuestions
                    .filter(q => q.runId === row.run?.id && q.status !== 'pending')
                    .map(q => <ChatQAEntry key={q.id} question={q} />)}
                </div>
              );
            })}
            {isRunning && isViewingLatestCycle && !rows.some(row => row.kind === 'final' && row.run === latestAttempt) && (
              <span role="status" className="inline-flex items-center gap-2 text-xs text-sky-300">
                <span className="size-1.5 rounded-full bg-current motion-safe:animate-pulse" />
                {latestAttempt ? 'Working…' : 'Waiting for the first response…'}
              </span>
            )}
            {!isRunning && isViewingLatestCycle && !attempts.length && messages.some(m => m.messageType === 'follow_up') && (
              <span role="status" className="text-sm text-zinc-400">Waiting for agent</span>
            )}
          </div>
        ) : (
          <div className="flex h-full min-h-[120px] flex-col items-center justify-center rounded-lg border border-dashed border-white/[0.07] bg-[#040508] px-4 py-6 text-center">
            <p className="font-mono text-xs text-zinc-400">
              No execution output yet
            </p>
            <p className="mt-1 font-mono text-[11px] text-zinc-500">
              Agent replies and tool activity will appear here.
            </p>
          </div>
        )}
      </div>

    </section>
  );
}

/* ─── Branch Picker (Autocomplete) ─── */

interface BranchPickerProps {
  taskId: string;
  pipelineId: string;
  currentBranch: string | null;
  isEditable: boolean;
  dependencyCandidates: { id: string; name: string }[];
  dependsOn: string[];
  onBranchChanged: () => void;
}

function BranchPicker({
  taskId,
  pipelineId,
  currentBranch,
  isEditable,
  dependencyCandidates,
  dependsOn,
  onBranchChanged,
}: BranchPickerProps) {
  const [input, setInput] = useState(currentBranch ?? '');
  const [branches, setBranches] = useState<string[]>([]);
  const [showDropdown, setShowDropdown] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uncommittedFiles, setUncommittedFiles] = useState<string[] | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Sync input with prop
  useEffect(() => {
    setInput(currentBranch ?? '');
    setError(null);
    setUncommittedFiles(null);
  }, [currentBranch]);

  // Fetch branches on focus
  const fetchBranches = useCallback(async () => {
    if (branches.length > 0) return; // already loaded
    setLoading(true);
    try {
      const { branches: list } = await api.fetchBranches(pipelineId);
      setBranches(list);
    } catch {
      setBranches([]);
    } finally {
      setLoading(false);
    }
  }, [pipelineId, branches.length]);

  // Filter branches by input
  const filtered = useMemo(() => {
    const q = input.toLowerCase().trim();
    if (!q) return branches;
    return branches.filter(b => b.toLowerCase().includes(q));
  }, [branches, input]);

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setShowDropdown(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const handleClear = async () => {
    setShowDropdown(false);
    setError(null);
    setUncommittedFiles(null);
    setInput('');
    try {
      await api.updateTask(taskId, { branch: null } as Partial<Task>);
      onBranchChanged();
    } catch {
      setInput(currentBranch ?? '');
    }
  };

  const handleSelect = async (branch: string) => {
    setShowDropdown(false);
    setError(null);
    setUncommittedFiles(null);

    // Clear case
    if (!branch.trim()) {
      void handleClear();
      return;
    }

    if (branch === (currentBranch ?? '')) return;

    setInput(branch);

    const result = await api.switchTaskBranch(taskId, branch);
    if (result.ok) {
      onBranchChanged();
    } else if (result.error === 'uncommitted_changes') {
      setError(result.message ?? 'Uncommitted changes in worktree');
      setUncommittedFiles(result.files ?? null);
      setInput(currentBranch ?? '');
    } else {
      setError(result.error ?? result.message ?? 'Failed to switch branch');
      setInput(currentBranch ?? '');
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const trimmed = input.trim();
      if (trimmed && trimmed !== (currentBranch ?? '')) {
        void handleSelect(trimmed);
      }
      setShowDropdown(false);
    } else if (e.key === 'Escape') {
      if (showDropdown) {
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation();
      }
      setShowDropdown(false);
      setInput(currentBranch ?? '');
    }
  };

  return (
    <div className="space-y-1.5">
      <div ref={containerRef} className="relative">
        <input
          ref={inputRef}
          aria-label="Task start source"
          className={
            'w-full rounded-lg border bg-[#050609] px-3 py-1.5 font-mono text-caption outline-none transition-colors ' +
            (error
              ? 'border-rose-500/60 text-rose-300'
              : 'border-white/[0.1] text-zinc-100 placeholder:text-zinc-500 focus:border-amber-400/60') +
            (!isEditable ? ' cursor-not-allowed opacity-50' : '')
          }
          disabled={!isEditable}
          onChange={(e) => {
            setInput(e.target.value);
            setError(null);
            setUncommittedFiles(null);
            if (!showDropdown) setShowDropdown(true);
          }}
          onFocus={() => {
            void fetchBranches();
            setShowDropdown(true);
          }}
          onKeyDown={handleKeyDown}
          placeholder="pipeline default / dependency output"
          value={input}
        />

        {/* Dropdown */}
        {showDropdown && isEditable && (
          <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-48 overflow-y-auto rounded-xl border border-white/[0.1] bg-[#07080d]/98 py-1 shadow-[0_24px_64px_rgba(0,0,0,0.88)] backdrop-blur-2xl">
            {loading ? (
              <div className="px-3 py-2 text-caption text-zinc-500">Loading branches...</div>
            ) : filtered.length === 0 ? (
              <div className="px-3 py-2 text-caption text-zinc-500">
                {input.trim() ? 'No matching branch found' : 'No branches'}
              </div>
            ) : (
              filtered.map(b => (
                <button
                  key={b}
                  type="button"
                  className={
                    'block w-full cursor-pointer px-3 py-1.5 text-left font-mono text-caption transition-colors hover:bg-white/[0.06] ' +
                    (b === (currentBranch ?? '') ? 'text-amber-300' : 'text-zinc-300')
                  }
                  onClick={() => void handleSelect(b)}
                >
                  {b}
                </button>
              ))
            )}
          </div>
        )}
      </div>

      {/* Error */}
      {error && (
        <div className="rounded-md border border-accent-red/30 bg-accent-red/5 p-2 text-caption text-accent-red">
          {error}
          {uncommittedFiles && uncommittedFiles.length > 0 && (
            <div className="mt-1 space-y-0.5 font-mono text-micro text-text-dim">
              {uncommittedFiles.slice(0, 5).map(f => (
                <div key={f}>{f}</div>
              ))}
              {uncommittedFiles.length > 5 && (
                <div>...and {uncommittedFiles.length - 5} more</div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Running warning */}
      {!isEditable && (
        <div className="text-micro text-text-dim">
          Start source can only be changed before the task runs.
        </div>
      )}

      {/* Dependency quick-select buttons */}
      {dependsOn.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="font-mono text-caption text-text-muted">Start from task:</span>
          {dependencyCandidates
            .filter(c => dependsOn.includes(c.id))
            .map(dep => (
              <Button
                className="h-5 px-1.5 font-mono text-caption"
                disabled={!isEditable}
                key={dep.id}
                onClick={() => void handleSelect(`task/${dep.id}`)}
                size="sm"
                variant={currentBranch === `task/${dep.id}` ? 'primary' : 'secondary'}
              >
                {dep.name}
              </Button>
            ))}
          {currentBranch && (
            <Button
              className="h-5 px-1.5 font-mono text-caption text-accent-red"
                disabled={!isEditable}
              onClick={() => void handleSelect('')}
              size="sm"
              variant="ghost"
            >
              Clear
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/* ─── Git Panel (Sidebar) ─── */

interface GitPanelProps {
  taskId: string;
  pipelineId: string;
  currentBranch: string | null;
  isEditable: boolean;
  isRunning: boolean;
  dependencyCandidates: { id: string; name: string }[];
  dependsOn: string[];
  sourceTaskId: string | null;
  sourceTaskName: string | null;
  sourceTaskStatus: TaskStatus | null;
  taskType: Task['taskType'];
  onOpenTask?: (taskId: string) => void;
}

function GitPanel({
  taskId,
  pipelineId,
  currentBranch,
  isEditable,
  isRunning,
  dependencyCandidates,
  dependsOn,
  sourceTaskId,
  sourceTaskName,
  sourceTaskStatus,
  taskType,
  onOpenTask,
}: GitPanelProps) {
  const [status, setStatus] = useState<api.GitStatus | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [actionResult, setActionResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<'merge' | 'rebase' | 'cleanup' | null>(null);
  const [conflictInfo, setConflictInfo] = useState<api.GitConflictError | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const s = await api.fetchGitStatus(taskId);
      setStatus(s);
    } catch {
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  const executeAction = async (action: 'merge' | 'rebase' | 'cleanup') => {
    setConfirmAction(null);
    setActionLoading(action);
    setActionResult(null);
    setConflictInfo(null);
    try {
      const result = await api.performGitAction(taskId, action);
      setActionResult(result);
      await fetchStatus();
    } catch (err) {
      const conflict = (err as Error & { conflict?: api.GitConflictError }).conflict;
      if (conflict) {
        setConflictInfo(conflict);
        setActionResult({ ok: false, message: conflict.message });
      } else {
        setActionResult({ ok: false, message: (err as Error).message });
      }
    } finally {
      setActionLoading(null);
    }
  };

  const handleShowDiff = async () => {
    if (showDiff) {
      setShowDiff(false);
      return;
    }
    try {
      const { diff: d } = await api.fetchGitDiff(taskId);
      setDiff(d);
      setShowDiff(true);
    } catch {
      setDiff('Failed to load diff');
      setShowDiff(true);
    }
  };

  if (loading) {
    return (
      <div className="space-y-2">
        <BranchPicker
          taskId={taskId}
          pipelineId={pipelineId}
          currentBranch={currentBranch}
          isEditable={isEditable}
          dependencyCandidates={dependencyCandidates}
          dependsOn={dependsOn}
          onBranchChanged={() => void fetchStatus()}
        />
        <div className="rounded-md border border-border-secondary bg-surface-1 p-2 text-caption text-text-dim">Loading git status...</div>
      </div>
    );
  }

  if (!status || (!status.exists && !status.worktreePath)) {
    return (
      <BranchPicker
        taskId={taskId}
        pipelineId={pipelineId}
        currentBranch={currentBranch}
        isEditable={isEditable}
        dependencyCandidates={dependencyCandidates}
        dependsOn={dependsOn}
        onBranchChanged={() => void fetchStatus()}
      />
    );
  }

  const usesParentCodeLine =
    !status.exists &&
    !currentBranch &&
    !!sourceTaskId &&
    (taskType === 'spawned' || taskType === 'system');
  const waitingOnParentReview = isWaitingOnParentReview(
    taskType,
    sourceTaskId,
    sourceTaskStatus,
    status.worktreeStatus ?? null,
  );

  const canMerge = status.commitsAhead > 0 && !status.isMerged;
  const canRebase = status.commitsBehind > 0 && !status.isMerged;
  const canCleanup = status.isMerged;
  const canViewDiff = status.commitsAhead > 0;

  const confirmLabels: Record<string, string> = {
    merge: `Finalize ${status.branch} into ${status.mainBranch}?`,
    rebase: `Sync ${status.branch} with ${status.mainBranch}? This rewrites history.`,
    cleanup: `Archive workspace and delete ${status.branch}?`,
  };

  return (
    <div className="space-y-2">
      {/* Actual working branch (read-only) */}
      {status.exists ? (
        <div className="grid grid-cols-[auto_1fr] gap-x-3 text-caption">
          <span className="text-text-dim">Code line</span>
          <span className="truncate font-mono text-accent-orange" title={status.branch}>{status.branch}</span>
        </div>
      ) : usesParentCodeLine ? (
        <div className="grid grid-cols-[auto_1fr] gap-x-3 text-caption">
          <span className="text-text-dim">Code line</span>
          <span className="font-mono text-text-secondary">
            No separate code line
          </span>
        </div>
      ) : null}

      {/* Start source picker (editable) */}
      <div>
        <span className="mb-1 block text-micro uppercase tracking-wider text-text-dim">Starts from</span>
        <BranchPicker
          taskId={taskId}
          pipelineId={pipelineId}
          currentBranch={currentBranch}
          isEditable={isEditable}
          dependencyCandidates={dependencyCandidates}
          dependsOn={dependsOn}
          onBranchChanged={() => void fetchStatus()}
        />
        <p className="mt-1 text-micro text-text-dim">
          This controls which branch an isolated workspace starts from.
        </p>
      </div>

      {/* Status badges */}
      <div className="flex flex-wrap gap-1">
        {!status.exists ? (
          <Badge size="sm" tone={usesParentCodeLine ? 'neutral' : 'warning'}>
            {usesParentCodeLine ? 'No separate code line' : 'Branch not found'}
          </Badge>
        ) : status.isMerged ? (
          <Badge size="sm" tone="success">Merged</Badge>
        ) : (
          <Badge size="sm" tone="info">Not merged</Badge>
        )}
        {status.worktreeStatus && status.worktreeStatus !== 'none' && (
          <Badge size="sm" tone={
            status.worktreeStatus === 'merged' ||
            status.worktreeStatus === 'merged_with_parent' ? 'success'
              : status.worktreeStatus === 'cleanup_blocked_dirty' ? 'warning'
              : status.worktreeStatus === 'archived_with_parent' ? 'neutral'
              : waitingOnParentReview ? 'warning'
              : status.worktreeStatus === 'ready_for_review' ? 'info'
                : 'neutral'
          }>
            {waitingOnParentReview
              ? 'Waiting on parent review'
              : usesParentCodeLine && status.worktreeStatus === 'ready_for_review'
              ? 'Review parent task'
              : getWorktreeStatusLabel(status.worktreeStatus)}
          </Badge>
        )}
        {status.commitsAhead > 0 && (
          <Badge size="sm" tone="neutral">{status.commitsAhead} ahead</Badge>
        )}
        {status.commitsBehind > 0 && (
          <Badge size="sm" tone="warning">{status.commitsBehind} behind</Badge>
        )}
        {status.hasUncommitted && (
          <Badge size="sm" tone="warning">Uncommitted</Badge>
        )}
      </div>

      {usesParentCodeLine && sourceTaskId ? (
        <div className="space-y-2">
          <div className="grid grid-cols-[auto_1fr] gap-x-3 text-caption">
            <span className="text-text-dim">Lifecycle owner</span>
            <span className="truncate font-mono text-text-secondary">
              {sourceTaskName ?? sourceTaskId}
            </span>
          </div>
          <p className="text-micro text-text-dim">
            {waitingOnParentReview
              ? 'This follow-up task is waiting on its parent task review. Review and finalize the parent task first.'
              : 'This follow-up task worked on its parent task&apos;s code line. Open the parent task to inspect the combined diff and take action.'}
          </p>
          <Button
            className="h-7 px-2 text-caption"
            onClick={() => onOpenTask?.(sourceTaskId)}
            size="sm"
            variant="secondary"
          >
            {sourceTaskName
              ? `${waitingOnParentReview ? 'Review parent task' : 'Open parent task'}: ${sourceTaskName}`
              : 'Open parent task'}
          </Button>
        </div>
      ) : status.worktreeStatus === 'merged_with_parent' ? (
        <p className="text-micro text-text-dim">
          This follow-up task was closed together with its parent task after
          the parent was finalized.
        </p>
      ) : status.worktreeStatus === 'archived_with_parent' ? (
        <p className="text-micro text-text-dim">
          This follow-up task was archived together with its parent task.
        </p>
      ) : status.worktreeStatus === 'ready_for_review' && (
        <p className="text-micro text-text-dim">
          Review happens here. Open the diff, then choose Finalize, Sync, or
          Archive workspace.
        </p>
      )}

      {/* Confirmation */}
      {confirmAction && (
        <div className="rounded-md border border-amber-800 bg-amber-950/30 p-2 space-y-2">
          <p className="text-caption text-amber-300">{confirmLabels[confirmAction]}</p>
          <div className="flex gap-1.5">
            <Button className="h-6 px-2 text-caption" onClick={() => executeAction(confirmAction)} size="sm" variant="primary">Confirm</Button>
            <Button className="h-6 px-2 text-caption" onClick={() => setConfirmAction(null)} size="sm" variant="ghost">Cancel</Button>
          </div>
        </div>
      )}

      {/* Action buttons */}
      {!confirmAction && (
        <div className="flex flex-wrap gap-1.5">
          {canViewDiff && (
            <Button
              className="h-6 px-2 text-caption"
              onClick={handleShowDiff}
              size="sm"
              variant="secondary"
            >
              Open Diff
            </Button>
          )}
          {canMerge && (
            <Button className="h-6 px-2 text-caption" disabled={isRunning || actionLoading !== null} onClick={() => setConfirmAction('merge')} size="sm" variant="primary">
              {actionLoading === 'merge' ? 'Finalizing...' : 'Finalize'}
            </Button>
          )}
          {canRebase && (
            <Button className="h-6 px-2 text-caption" disabled={isRunning || actionLoading !== null} onClick={() => setConfirmAction('rebase')} size="sm" variant="secondary">
              {actionLoading === 'rebase' ? 'Syncing...' : 'Sync'}
            </Button>
          )}
          {canCleanup && (
            <Button className="h-6 px-2 text-caption" disabled={isRunning || actionLoading !== null} onClick={() => setConfirmAction('cleanup')} size="sm" variant="secondary">
              {actionLoading === 'cleanup' ? 'Archiving...' : 'Archive workspace'}
            </Button>
          )}
        </div>
      )}

      {isRunning && (
        <div className="text-micro text-text-dim">
          Stop the task before finalizing, syncing, or archiving its workspace.
        </div>
      )}

      {/* Action result */}
      {actionResult && (
        <div className={`rounded-md border p-2 text-caption ${
          actionResult.ok
            ? 'border-green-800 bg-green-950/30 text-green-400'
            : 'border-red-800 bg-red-950/30 text-red-400'
        }`}>
          {actionResult.message}
        </div>
      )}

      {/* Conflict info */}
      {conflictInfo && (
        <div className="rounded-md border border-amber-800 bg-amber-950/30 p-2 space-y-1">
          {conflictInfo.conflictFiles.length > 0 && (
            <div className="space-y-0.5">
              <span className="text-caption font-semibold tracking-wider text-amber-400 uppercase">Conflicts</span>
              <div className="rounded bg-surface-2 p-1.5">
                {conflictInfo.conflictFiles.map((f) => (
                  <div key={f} className="truncate font-mono text-caption text-amber-300">{f}</div>
                ))}
              </div>
            </div>
          )}
          {conflictInfo.fixerTaskId && (
            <p className="text-caption text-amber-300">
              Fixer task <span className="font-mono text-accent-orange">{conflictInfo.fixerTaskId}</span> spawned.
            </p>
          )}
        </div>
      )}

      <Modal
        accentRgb={[56, 189, 248]}
        className="h-[85vh] max-w-[min(1100px,92vw)]"
        description="Review the full patch for this code line."
        eyebrow="Git Patch Review"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button onClick={() => setShowDiff(false)} size="sm" variant="ghost">
              Close
            </Button>
          </div>
        }
        onOpenChange={setShowDiff}
        open={showDiff}
        title={
          <div className="space-y-1">
            <div>Diff Viewer</div>
            {status.exists && (
              <div className="font-mono text-caption font-normal text-zinc-400">
                {status.branch} vs {status.mainBranch}
              </div>
            )}
          </div>
        }
      >
        <div className="h-full overflow-auto rounded-xl border border-white/[0.08] bg-[#040508] p-4">
          <pre className="whitespace-pre font-mono text-caption leading-5">
            {(diff ?? '').split('\n').map((line, i) => {
              let cls = 'text-text-dim';
              if (line.startsWith('+') && !line.startsWith('+++')) cls = 'text-green-400';
              else if (line.startsWith('-') && !line.startsWith('---')) cls = 'text-red-400';
              else if (line.startsWith('@@')) cls = 'text-accent-blue';
              else if (line.startsWith('diff ')) cls = 'text-text-secondary font-semibold';
              return <div key={i} className={cls}>{line}</div>;
            })}
          </pre>
        </div>
      </Modal>
    </div>
  );
}

/* ─── Collapsible Sidebar Section ─── */

function SidebarSection({ id, title, children, defaultOpen = true, collapsed, onToggle }: {
  id: string;
  title: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
  collapsed: Record<string, boolean>;
  onToggle: (key: string) => void;
}) {
  const isOpen = collapsed[id] === undefined ? defaultOpen : !collapsed[id];
  return (
    <section className="space-y-2">
      <button
        type="button"
        className="flex w-full items-center justify-between"
        onClick={() => onToggle(id)}
      >
        <SectionHeader>{title}</SectionHeader>
        <span className="font-mono text-caption text-text-dim">{isOpen ? '[-]' : '[+]'}</span>
      </button>
      {isOpen && children}
    </section>
  );
}

/* ─── Main TaskDrawer ─── */

interface TaskDrawerProps {
  task: Task;
  tasks: Task[];
  agents: Agent[];
  pipelineId: string;
  actionMessage?: string | null;
  onClose: () => void;
  onDismissActionMessage?: () => void;
  onOpenTask?: (taskId: string) => void;
  onRefresh?: () => Promise<void> | void;
  onUpdate: (update: Partial<Task>) => Promise<void> | void;
  onApprove?: (id: string) => void;
  onReject?: (id: string) => void;
  onAbort?: (id: string) => void;
  onRetry?: (id: string, followUpPrompt?: string) => Promise<boolean | void> | void;
  onStart?: (id: string) => void;
  onSkip?: (id: string) => void;
  onDelete?: (id: string) => void;
  onArchive?: (id: string) => void;
}

export function TaskDrawer(props: TaskDrawerProps) {
  return <TaskInspector key={props.task.id} {...props} />;
}

function TaskInspector({
  task,
  tasks,
  agents,
  pipelineId,
  actionMessage,
  onClose,
  onDismissActionMessage,
  onOpenTask,
  onRefresh,
  onUpdate,
  onApprove,
  onReject,
  onAbort,
  onRetry,
  onStart,
  onSkip,
  onDelete,
  onArchive,
}: TaskDrawerProps) {
  const { getModel } = useModels();
  const [input, setInput] = useState(task.input);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [execOutput, setExecOutput] = useState<ExecutionOutput | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachmentsLoading, setAttachmentsLoading] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [pendingUploads, setPendingUploads] = useState<
    PendingTaskAttachmentUpload[]
  >([]);
  const [showRestartConfirm, setShowRestartConfirm] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [note, setNote] = useState(task.userNote ?? '');
  const [noteDirty, setNoteDirty] = useState(false);
  const [noteSaving, setNoteSaving] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<Attachment | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'execution' | 'brief' | 'gates_git' | 'config'>(
    task.status === 'queued' || task.status === 'awaiting_approval' ? 'brief' : 'execution',
  );

  const dialog = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const attachmentRequestRef = useRef(0);
  const uploadTimersRef = useRef<
    Map<string, ReturnType<typeof setInterval>>
  >(new Map());

  const isRunning = task.status === 'running';
  const isLocked = isRunning;
  const canEditGitStartSource = canEditStartSource(task.status);
  const canManageAttachments = !isRunning;

  const parsedTaskOutput = useMemo(() => {
    if (!task.output) return null;
    return parseCliOutput(task.output);
  }, [task.output]);
  const isUploadingFiles = pendingUploads.some(
    (upload) => upload.status === 'uploading',
  );

  useEffect(() => {
    setInput(task.input);
    setNote(task.userNote ?? '');
    setNoteDirty(false);
    setUpdateError(null);
  }, [task.id, task.input, task.name, task.branch, task.userNote, task.model]);

  const clearUploadTimer = useCallback((uploadId: string) => {
    const timer = uploadTimersRef.current.get(uploadId);
    if (!timer) {
      return;
    }

    clearInterval(timer);
    uploadTimersRef.current.delete(uploadId);
  }, []);

  const beginUploadProgress = useCallback((uploadId: string) => {
    clearUploadTimer(uploadId);

    const timer = setInterval(() => {
      setPendingUploads((currentUploads) =>
        currentUploads.map((upload) => {
          if (upload.id !== uploadId || upload.status !== 'uploading') {
            return upload;
          }

          return {
            ...upload,
            progress: Math.min(upload.progress + 12, 92),
          };
        }),
      );
    }, 220);

    uploadTimersRef.current.set(uploadId, timer);
  }, [clearUploadTimer]);

  const loadAttachments = useCallback(async () => {
    const requestId = attachmentRequestRef.current + 1;
    attachmentRequestRef.current = requestId;
    setAttachmentsLoading(true);
    setAttachmentError(null);

    try {
      const nextAttachments = await api.getTaskAttachments(task.id);
      if (attachmentRequestRef.current !== requestId) {
        return;
      }
      setAttachments(nextAttachments);
    } catch (error) {
      if (attachmentRequestRef.current !== requestId) {
        return;
      }
      setAttachmentError(toErrorMessage(error));
    } finally {
      if (attachmentRequestRef.current === requestId) {
        setAttachmentsLoading(false);
      }
    }
  }, [task.id]);

  useEffect(() => {
    for (const uploadId of uploadTimersRef.current.keys()) {
      clearUploadTimer(uploadId);
    }
    setAttachments([]);
    setPendingUploads([]);
    setAttachmentError(null);
    void loadAttachments();
  }, [clearUploadTimer, loadAttachments]);

  useEffect(() => {
    return () => {
      for (const uploadId of uploadTimersRef.current.keys()) {
        clearUploadTimer(uploadId);
      }
    };
  }, [clearUploadTimer]);

  const safeUpdate = useCallback(
    async (update: Partial<Task>) => {
      try {
        await onUpdate(update);
        setUpdateError(null);
      } catch {
        setUpdateError('Could not save task changes.');
      }
    },
    [onUpdate],
  );

  const fetchOutput = useCallback(async () => {
    if (task.status === 'queued') return;
    try {
      const output = await api.getTaskOutput(task.id);
      setExecOutput((previous) => mergeExecutionOutput(previous, output));
    } catch {
      // Ignore transient errors
    }
  }, [task.id, task.status]);

  useEffect(() => {
    void fetchOutput();
    if (task.status === 'running') {
      pollRef.current = setInterval(() => {
        void fetchOutput();
      }, 1000);
    }
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [fetchOutput, task.id, task.status]);

  useEffect(() => {
    setShowRestartConfirm(false);
    setRestarting(false);
  }, [task.id, task.status]);

  const dependencyCandidates = useMemo(() => {
    return tasks.filter((candidate) => candidate.id !== task.id);
  }, [task.id, tasks]);

  const agent = agents.find((a) => a.id === task.agentId);

  const isCompleted = task.status === 'completed';
  const canFollowUp = isCompleted && !!onRetry;
  const needsReauth = task.status === 'auth_required';
  const canRestartFresh = task.status === 'completed' || task.status === 'failed' || task.status === 'blocked' || task.status === 'rejected' || needsReauth;
  const showComposer = isRunning || (canRestartFresh && !!onRetry);

  const submitMessage = async (text: string) => {
    if (isRunning) {
      await api.steerTaskMidRun(task.id, text);
      await onRefresh?.();
      return true;
    }
    if (!onRetry) return false;
    return (await onRetry(task.id, text || undefined)) !== false;
  };

  const uploadAttachmentFile = useCallback(async (file: File, uploadId: string) => {
    setPendingUploads((currentUploads) =>
      currentUploads.map((upload) =>
        upload.id === uploadId
          ? {
              ...upload,
              errorMessage: undefined,
              progress: 8,
              status: 'uploading',
            }
          : upload,
      ),
    );
    beginUploadProgress(uploadId);

    try {
      const uploadedAttachment = await api.uploadTaskAttachment(task.id, file);
      clearUploadTimer(uploadId);
      setAttachments((currentAttachments) => [
        ...currentAttachments,
        uploadedAttachment,
      ]);
      setPendingUploads((currentUploads) =>
        currentUploads.filter((upload) => upload.id !== uploadId),
      );
    } catch (error) {
      clearUploadTimer(uploadId);
      setPendingUploads((currentUploads) =>
        currentUploads.map((upload) =>
          upload.id === uploadId
            ? {
                ...upload,
                errorMessage: toErrorMessage(error),
                progress: 100,
                status: 'error',
              }
            : upload,
        ),
      );
      setAttachmentError(toErrorMessage(error));
    }
  }, [beginUploadProgress, clearUploadTimer, task.id]);

  const handleUploadFiles = useCallback(async (files: File[]) => {
    setAttachmentError(null);

    const uploads = files.map((file) => ({
      id: mkId(),
      file,
      name: file.name,
      progress: 0,
      sizeBytes: file.size,
      status: 'uploading' as const,
    }));

    setPendingUploads((currentUploads) => [...currentUploads, ...uploads]);

    try {
      await Promise.all(
        uploads.map((upload) => uploadAttachmentFile(upload.file, upload.id)),
      );
    } finally {
      // individual upload rows track their own lifecycle
    }
  }, [uploadAttachmentFile]);

  const handleRetryUpload = useCallback((uploadId: string) => {
    const pendingUpload = pendingUploads.find((upload) => upload.id === uploadId);
    if (!pendingUpload?.file) {
      return;
    }

    setAttachmentError(null);
    void uploadAttachmentFile(pendingUpload.file, uploadId);
  }, [pendingUploads, uploadAttachmentFile]);

  const handleDismissUploadError = useCallback((uploadId: string) => {
    clearUploadTimer(uploadId);
    setPendingUploads((currentUploads) =>
      currentUploads.filter((upload) => upload.id !== uploadId),
    );
  }, [clearUploadTimer]);

  const handleDeleteAttachment = useCallback(async (attachmentId: string) => {
    try {
      await api.deleteTaskAttachment(task.id, attachmentId);
      setAttachments((currentAttachments) =>
        currentAttachments.filter((attachment) => attachment.id !== attachmentId),
      );
      setAttachmentError(null);
    } catch (error) {
      setAttachmentError(toErrorMessage(error));
    }
  }, [task.id]);

  const handleAttachmentClick = useCallback((attachment: Attachment) => {
    if (attachment.mimeType?.startsWith('image/')) {
      setPreviewAttachment(attachment);
    } else {
      window.open(
        api.getAttachmentDownloadUrl(attachment.id),
        '_blank',
        'noopener',
      );
    }
  }, []);

  const handleRestartFresh = async () => {
    setRestarting(true);
    setUpdateError(null);
    try {
      await api.restartTaskFresh(task.id);
      setShowRestartConfirm(false);
      setInspectorTab('execution');
      await onRefresh?.();
    } catch (err) {
      setUpdateError(toErrorMessage(err));
    } finally {
      setRestarting(false);
    }
  };

  const handleNoteSave = async () => {
    setNoteSaving(true);
    setUpdateError(null);
    try {
      await api.updateTaskNote(task.id, note);
      setNoteDirty(false);
    } catch (err) {
      setUpdateError(toErrorMessage(err));
    } finally {
      setNoteSaving(false);
    }
  };

  const taskCost = task.costUsd != null ? formatCost(task.costUsd) : null;
  const panelClassName = 'rounded-xl border border-white/[0.08] bg-[#08090e] p-4';
  const mutedPanelClassName = 'rounded-xl border border-white/[0.06] bg-[#06070b] p-4';

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (previewAttachment) {
        setPreviewAttachment(null);
        return;
      }
      // Do not close TaskDrawer if a nested modal/dialog (e.g. Git Diff Viewer) is mounted on top
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs.length > 1) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, previewAttachment]);
  const upstreamTasks = useMemo(
    () => task.dependsOn
      .map((id) => tasks.find((t) => t.id === id))
      .filter((t): t is Task => Boolean(t)),
    [task.dependsOn, tasks],
  );
  const downstreamTasks = useMemo(
    () => tasks.filter((t) => t.dependsOn.includes(task.id)),
    [task.id, tasks],
  );
  const kineticKind = inferKineticKind({
    name: task.name,
    agentId: task.agentId,
    ownedPaths: task.ownedPaths,
    status: task.status,
    verificationStatus: task.verificationStatus,
  });
  const headerAccentHex =
    task.verificationStatus === 'healing' || task.status === 'failed' || task.status === 'blocked'
      ? '#fda4af'
      : task.status === 'running' || task.status === 'completed'
        ? '#6ee7b7'
        : task.status === 'awaiting_approval'
          ? '#fcd34d'
          : '#cbd5e1';
  const modelShort = getModel(task.model)?.label ?? task.model.split(':').pop() ?? task.model;

  const renderPrimaryActions = () => (
    <>
      {task.status === 'awaiting_approval' && onApprove && (
        <Button className="h-10 px-3" disabled={isUploadingFiles} onClick={() => { setInspectorTab('execution'); onApprove(task.id); }} size="sm" variant="primary">
          Approve
        </Button>
      )}
      {task.status === 'awaiting_approval' && onReject && (
        <Button className="h-10 px-3" onClick={() => onReject(task.id)} size="sm" variant="danger">
          Reject
        </Button>
      )}
      {task.status === 'queued' && onStart && (
        <Button className="h-10 px-3" disabled={isUploadingFiles} onClick={() => { setInspectorTab('execution'); onStart(task.id); }} size="sm" variant="primary">
          <TaskIcon name="play" /> Start
        </Button>
      )}
      {task.status === 'queued' && onSkip && (
        <Button className="h-10 px-3" onClick={() => onSkip(task.id)} size="sm" variant="secondary">
          Skip
        </Button>
      )}
    </>
  );

  const renderSecondaryActions = () => (
    <>
      {onArchive && task.status !== 'running' && (
        <Button
          className="h-7 px-2 text-caption"
          onClick={() => {
            onArchive(task.id);
            onClose();
          }}
          size="sm"
          variant="ghost"
        >
          Archive
        </Button>
      )}
      {onDelete && task.status !== 'running' && (
        showDeleteConfirm ? (
          <>
            <Button className="h-7 px-2 text-caption" onClick={() => onDelete(task.id)} size="sm" variant="danger">
              Confirm delete
            </Button>
            <Button className="h-7 px-2 text-caption" onClick={() => setShowDeleteConfirm(false)} size="sm" variant="ghost">
              Cancel
            </Button>
          </>
        ) : (
          <Button className="h-7 px-2 text-caption" onClick={() => setShowDeleteConfirm(true)} size="sm" variant="ghost">
            Delete
          </Button>
        )
      )}
    </>
  );

  const taskControlsPanel = (
    <section className={panelClassName}>
      <SectionHeader>Task Controls</SectionHeader>
      <div className="mt-3 space-y-3">
        <div>
          <label className="mb-1 block font-mono text-micro tracking-[0.08em] text-text-dim uppercase">
            Agent
          </label>
          <Select
            aria-label="Crew Member"
            disabled={isLocked}
            onChange={(event) => {
              const newAgentId = event.target.value;
              const newAgent = agents.find((item) => item.id === newAgentId);
              const update: Partial<Task> = { agentId: newAgentId };
              if (newAgent?.defaultModel) {
                update.model = newAgent.defaultModel;
              }
              void safeUpdate(update);
            }}
            value={task.agentId}
          >
            {agents.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}{item.title ? ` - ${item.title}` : ''}
              </option>
            ))}
          </Select>
        </div>

        <div>
          <label className="mb-1 block font-mono text-micro tracking-[0.08em] text-text-dim uppercase">
            Model
          </label>
          <ModelSelector
            disabled={isLocked}
            onChange={(model) => { void safeUpdate({ model }); }}
            size="sm"
            value={task.model}
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block font-mono text-micro tracking-[0.08em] text-text-dim uppercase">
              Approval
            </label>
            <Select
              aria-label="Approval mode"
              onChange={(event) => {
                void safeUpdate({ approval: event.target.value as ApprovalMode });
              }}
              value={task.approval}
            >
              {APPROVAL_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {formatApproval(mode)}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <label className="mb-1 block font-mono text-micro tracking-[0.08em] text-text-dim uppercase">
              Priority
            </label>
            <Select
              aria-label="Priority"
              onChange={(event) => {
                const value = event.target.value;
                void safeUpdate({ priority: value ? (value as TaskPriority) : null });
              }}
              value={task.priority ?? ''}
            >
              <option value="">None</option>
              {PRIORITIES.map((priority) => (
                <option key={priority.key} value={priority.key}>
                  {priority.label}
                </option>
              ))}
            </Select>
          </div>
        </div>

        {task.autoRetry && (
          <div className="flex items-center gap-2">
            <Badge size="sm" tone="warning">Auto Retry</Badge>
            <span className="font-mono text-caption text-text-dim">enabled for this task</span>
          </div>
        )}
      </div>
    </section>
  );

  const gitPanel = (
    <section className={panelClassName}>
      <SectionHeader>Git Actions</SectionHeader>
      <div className="mt-3">
        <GitPanel
          taskId={task.id}
          pipelineId={pipelineId}
          currentBranch={task.branch ?? null}
          isEditable={canEditGitStartSource}
          isRunning={isRunning}
          dependencyCandidates={dependencyCandidates}
          dependsOn={task.dependsOn}
          sourceTaskId={task.sourceTaskId}
          sourceTaskName={
            task.sourceTaskName
              ?? (task.sourceTaskId
                ? tasks.find((item) => item.id === task.sourceTaskId)?.name ?? null
                : null)
          }
          sourceTaskStatus={task.sourceTaskStatus ?? null}
          taskType={task.taskType}
          onOpenTask={onOpenTask}
        />
      </div>
    </section>
  );

  const flowPanel = (
    <section className={panelClassName}>
      <SectionHeader>Flow</SectionHeader>
      <div className="mt-3">
        <TaskFlowView task={task} tasks={tasks} agents={agents} />
      </div>
    </section>
  );

  const tagsPanel = (
    <section className={panelClassName}>
      <SectionHeader>Tags</SectionHeader>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {PRESET_TAGS.map((tag) => {
          const selected = task.tags.includes(tag);
          const color = getTagColor(tag);
          return (
            <button
              key={tag}
              type="button"
              onClick={() => {
                const nextTags = selected
                  ? task.tags.filter((item) => item !== tag)
                  : [...task.tags, tag];
                void safeUpdate({ tags: nextTags });
              }}
              className="rounded-md border px-2 py-0.5 font-mono text-caption font-medium transition-all"
              style={selected
                ? { borderColor: color, color, backgroundColor: `${color}15` }
                : { borderColor: 'var(--border-secondary)', color: 'var(--text-dim)' }
              }
            >
              {tag}
            </button>
          );
        })}
      </div>
    </section>
  );

  const notesPanel = (
    <section className={panelClassName}>
      <SectionHeader>Notes</SectionHeader>
      <div className="mt-3 space-y-3">
        <Textarea
          aria-label="Task notes"
          className="text-caption"
          onBlur={() => { if (noteDirty) void handleNoteSave(); }}
          onChange={(e) => { setNote(e.target.value); setNoteDirty(true); }}
          placeholder={isCompleted
            ? 'Add merge notes, review comments...'
            : 'Additional instructions for the agent...'}
          rows={4}
          value={note}
        />
        {noteDirty && (
          <div className="flex justify-end">
            <Button
              className="h-7 px-3 text-caption"
              disabled={noteSaving}
              onClick={handleNoteSave}
              size="sm"
              variant="secondary"
            >
              {noteSaving ? 'Saving...' : 'Save notes'}
            </Button>
          </div>
        )}
      </div>
    </section>
  );

  const advancedPanel = (
    <details className={mutedPanelClassName}>
      <summary className="cursor-pointer list-none font-mono text-[10px] font-semibold tracking-[0.16em] text-zinc-400 uppercase hover:text-zinc-200">
        Advanced context
      </summary>
      <div className="mt-3 space-y-3">
        <div className="rounded-lg border border-white/[0.07] bg-[#040508] px-3.5 py-2.5">
          <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-caption">
            <span className="text-zinc-500">Type</span>
            <span className="font-mono text-zinc-200">{task.taskType}</span>
            <span className="text-zinc-500">Dependencies</span>
            <span className="font-mono text-zinc-200">{task.dependsOn.length}</span>
            <span className="text-zinc-500">Workspace mode</span>
            <span className="font-mono text-zinc-200">
              {getWorkspaceModeLabel(task)}
            </span>
            <span className="text-zinc-500">Starts from</span>
            <span className="font-mono text-zinc-200">{getStartsFromLabel(task)}</span>
            <span className="text-zinc-500">Workspace path</span>
            <span className="break-all font-mono text-zinc-300">
              {task.worktreePath ??
                (task.useWorktree ? 'pending isolated workspace' : 'shared project workspace')}
            </span>
          </div>
        </div>
      </div>
    </details>
  );

  const files = (attachmentsLoading || attachments.length || pendingUploads.length || attachmentError) ? (
    <>
      {attachmentsLoading && <span className="text-xs text-zinc-400">Loading files…</span>}
      {attachmentError && (
        <span className="flex items-center gap-1 text-micro text-accent-red">
          {attachmentError}
          <button className="underline" onClick={() => void loadAttachments()} type="button">Retry</button>
        </span>
      )}
      {attachments.map((a) => (
        <AttachmentChip
          key={a.id}
          name={a.originalName}
          size={a.sizeBytes}
          mimeType={a.mimeType}
          onDelete={canManageAttachments ? () => handleDeleteAttachment(a.id) : undefined}
          onClick={() => handleAttachmentClick(a)}
        />
      ))}
      {pendingUploads.map((p) => (
        <AttachmentChip
          key={p.id}
          name={p.name}
          size={p.sizeBytes}
          status={p.status}
          progress={p.progress}
          errorMessage={p.errorMessage}
          onRetry={() => handleRetryUpload(p.id)}
          onDismiss={() => handleDismissUploadError(p.id)}
        />
      ))}
    </>
  ) : null;

  const briefEditorPanel = (
    <section className="pt-2 pb-4">
      <TaskDetailWithAttachments
        files={files}
        input={input}
        isLocked={isLocked}
        onBlur={() => {
          if (input !== task.input) {
            void safeUpdate({ input });
          }
        }}
        onChange={setInput}
        onUploadFiles={handleUploadFiles}
      />
    </section>
  );

  const executionPanel = (
    <section className="mx-auto flex min-h-0 [@media(min-height:600px)]:min-h-[min(24dvh,12rem)] w-full max-w-[848px] flex-1 flex-col px-3 sm:px-6">
      <ExecutionRunViewer
        agents={agents}
        agentId={task.agentId}
        taskId={task.id}
        taskStatus={task.status}
        prompt={task.input}
        isRunning={isRunning}
        liveOutput={execOutput}
        parsedOutput={parsedTaskOutput}
      />
    </section>
  );

  const executionLayout = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <nav aria-label="Task views" className="flex shrink-0 gap-1 overflow-x-auto border-b border-white/10 px-2 sm:gap-4 sm:px-6">
        {([
          ['execution', 'Chat', 'chat'],
          ['brief', 'Brief', 'brief'],
          ['gates_git', 'Gates & Git', 'branch'],
          ['config', 'Settings', 'settings'],
        ] as const).map(([id, label, icon]) => (
          <button
            key={id}
            type="button"
            aria-current={inspectorTab === id ? 'page' : undefined}
            className={cn(
              'flex min-h-[44px] shrink-0 grow items-center justify-center gap-2 border-b-2 px-1 text-xs font-medium sm:grow-0 sm:px-2 sm:text-sm',
              inspectorTab === id ? 'border-amber-400 text-amber-300' : 'border-transparent text-zinc-400 hover:text-white',
            )}
            onClick={() => setInspectorTab(id)}
          >
            <TaskIcon name={icon} className="hidden size-4 sm:block" />
            {label}
          </button>
        ))}
      </nav>

      <div className={cn('min-h-0 flex-1 flex-col overflow-y-auto', inspectorTab === 'execution' ? 'flex' : 'hidden')}>
        {executionPanel}
        {needsReauth && (
          <p role="alert" className="mx-4 my-1 text-sm text-amber-200">
            Sign in again before retrying. For Docker, check Settings → Autonomy &amp; Guardrails. For local agents, use the terminal.
          </p>
        )}
        {showComposer && (
          <TaskComposer
            mode={isRunning ? 'steer' : canFollowUp ? 'send' : 'retry'}
            agentName={agent?.name ?? task.agentId}
            model={modelShort}
            uploading={isUploadingFiles || pendingUploads.some(upload => upload.status === 'error')}
            attachments={files}
            onAttach={handleUploadFiles}
            onSettings={() => setInspectorTab('config')}
            onStop={isRunning && onAbort ? () => onAbort(task.id) : undefined}
            onSubmit={submitMessage}
          />
        )}
      </div>

      {inspectorTab === 'brief' && (
        <div className="w-full flex-1 overflow-y-auto px-4 py-3 sm:px-6">
          <div className="mx-auto max-w-[800px]">
            {briefEditorPanel}
            {/* Linked tasks */}
            {(upstreamTasks.length > 0 || downstreamTasks.length > 0) && (
              <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-white/[0.07] bg-[#08090e] px-3.5 py-2 font-mono text-xs">
                {upstreamTasks.length > 0 && (
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 [overflow-wrap:anywhere]">
                    <span className="text-zinc-300">Depends on:</span>
                    {upstreamTasks.map((dep) => (
                      <button
                        key={dep.id}
                        className="min-h-9 max-w-full rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 text-sky-200 transition hover:border-sky-400/60 hover:bg-sky-500/20"
                        onClick={() => onOpenTask?.(dep.id)}
                        type="button"
                      >
                        {dep.name} ({dep.status})
                      </button>
                    ))}
                  </div>
                )}
                {downstreamTasks.length > 0 && (
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 [overflow-wrap:anywhere]">
                    <span className="text-zinc-300">Unlocks:</span>
                    {downstreamTasks.map((next) => (
                      <button
                        key={next.id}
                        className="min-h-9 max-w-full rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-amber-200 transition hover:border-amber-400/60 hover:bg-amber-500/20"
                        onClick={() => onOpenTask?.(next.id)}
                        type="button"
                      >
                        {next.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {inspectorTab === 'gates_git' && (
        <div className="flex-1 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div className="space-y-4 lg:col-span-5">
              <TaskVerificationPanel task={task} />
              <TaskCheckpointsPanel
                onForked={(forkedId) => onOpenTask?.(forkedId)}
                onMutated={onRefresh}
                task={task}
              />
              {flowPanel}
            </div>
            <div className="space-y-4 lg:col-span-7">
              <TaskLiveSteerPanel onSteered={onRefresh} task={task} />
              {gitPanel}
            </div>
          </div>
        </div>
      )}

      {inspectorTab === 'config' && (
        <div className="flex-1 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="space-y-4">
              {taskControlsPanel}
              {tagsPanel}
            </div>
            <div className="space-y-4">
              {notesPanel}
              <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-300">
                {task.tokens != null && <span>{task.tokens.toLocaleString()} tokens</span>}
                {taskCost && <span>{taskCost}</span>}
              </div>
              {advancedPanel}
              {!isRunning && (
                <section className={panelClassName}>
                  <SectionHeader>Task actions</SectionHeader>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {canRestartFresh && (showRestartConfirm ? (
                      <>
                        <p className="w-full text-sm text-zinc-300">End this conversation and start a fresh run?</p>
                        <Button disabled={restarting} onClick={handleRestartFresh} variant="danger">
                          {restarting ? 'Restarting…' : 'Confirm restart'}
                        </Button>
                        <Button disabled={restarting} onClick={() => setShowRestartConfirm(false)} variant="ghost">Cancel</Button>
                      </>
                    ) : (
                      <Button onClick={() => setShowRestartConfirm(true)} variant="secondary">
                        <TaskIcon name="retry" /> Restart
                      </Button>
                    ))}
                    {renderSecondaryActions()}
                  </div>
                </section>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-md sm:p-5"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      role="presentation"
    >
      <section
        aria-modal="true"
        className="font-ui relative flex h-dvh outline-none w-full max-w-[960px] flex-col overflow-hidden bg-surface-0 sm:h-[min(92dvh,900px)] sm:rounded-2xl sm:border sm:border-border-secondary [&_button:enabled]:cursor-pointer [&_button:focus-visible]:outline-2 [&_button:focus-visible]:-outline-offset-2 [&_button:focus-visible]:outline-amber-300"
        role="dialog"
        ref={dialog}
        tabIndex={-1}
        aria-labelledby="task-title"
      >
        <header className="relative max-h-[32dvh] shrink-0 overflow-y-auto px-4 pt-4 pb-2 sm:px-6 sm:pt-5">
          <div className="flex items-start gap-3">
            <div className="hidden size-10 shrink-0 items-center justify-center rounded-xl bg-white/5 sm:flex">
              <StreamKineticGlyph
                animated={isRunning || task.verificationStatus === 'healing'}
                color={headerAccentHex}
                energized={isRunning || task.verificationStatus === 'healing'}
                kind={kineticKind}
              />
            </div>
            <div className="min-w-0 flex-1">
              <h2 id="task-title" className="font-display text-lg leading-snug font-semibold text-white [overflow-wrap:anywhere] sm:text-xl">
                {task.name}
              </h2>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
                <Badge className="text-xs" size="sm" tone={statusToBadgeTone(task.status)}>{formatStatus(task.status)}</Badge>
                <span>Wave {task.stage + 1}</span>
                <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
                  <CrewAvatar seed={agent?.avatarSeed || agent?.name || task.agentId} size="xs" />
                  {agent?.name ?? task.agentId}
                </span>
                {task.duration && <span className="inline-flex items-center gap-1"><TaskIcon name="clock" className="size-3.5" />{task.duration}</span>}
                {taskCost && <span className="hidden sm:inline">{taskCost}</span>}
              </div>
            </div>
            <button type="button" aria-label="Close panel" onClick={onClose}
              className="grid size-[44px] shrink-0 place-items-center rounded-full text-zinc-300 hover:bg-white/10 hover:text-white">
              <TaskIcon name="close" className="size-5" />
            </button>
          </div>
          {(task.status === 'queued' || task.status === 'awaiting_approval') && (
            <div className="mt-3 flex flex-wrap items-center gap-2 sm:pl-[52px]">{renderPrimaryActions()}</div>
          )}
        </header>

        {(actionMessage || updateError) && (
          <div
            className={cn(
              'mx-5 mt-3 flex items-center gap-2 rounded-xl px-3.5 py-2 text-xs',
              actionMessage
                ? 'border border-amber-400/35 bg-amber-500/10 text-amber-200'
                : 'border border-rose-500/35 bg-rose-500/10 text-rose-200',
            )}
          >
            <span className="min-w-0 flex-1">{actionMessage || updateError}</span>
            {actionMessage && onDismissActionMessage && (
              <button
                className="shrink-0 font-mono text-xs text-zinc-400 transition-colors hover:text-white"
                onClick={onDismissActionMessage}
                type="button"
              >
                x
              </button>
            )}
          </div>
        )}

        {task.interactiveMode && task.status === 'running' && (
          <div className="px-5 pt-3">
            <QuestionBanner isRunning taskId={task.id} pipelineId={pipelineId} />
          </div>
        )}

        {executionLayout}

        {/* Image preview modal */}
        {previewAttachment && (
          <div
            className="animate-fade-in fixed inset-0 z-[100] flex items-center justify-center bg-black/85 backdrop-blur-md"
            onClick={() => setPreviewAttachment(null)}
            onKeyDown={(e) => { if (e.key === 'Escape') setPreviewAttachment(null); }}
            role="dialog"
            tabIndex={-1}
          >
            <button
              aria-label="Close preview"
              className="absolute right-5 top-5 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-white/[0.12] bg-[#08090e]/90 text-zinc-300 transition hover:border-white/[0.25] hover:text-white"
              onClick={() => setPreviewAttachment(null)}
              type="button"
            >
              <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 16 16">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
            <img
              alt={previewAttachment.originalName}
              className="max-h-[85vh] max-w-[90vw] rounded-2xl border border-white/[0.1] object-contain shadow-[0_24px_80px_rgba(0,0,0,0.9)]"
              onClick={(e) => e.stopPropagation()}
              src={api.getAttachmentUrl(previewAttachment.id)}
            />
            <div className="absolute bottom-6 left-1/2 -translate-x-1/2 rounded-full border border-white/[0.1] bg-[#08090e]/95 px-4 py-1.5 font-mono text-[11px] text-zinc-300 backdrop-blur-xl">
              {previewAttachment.originalName}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
