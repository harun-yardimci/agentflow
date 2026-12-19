import type { Agent, ApprovalMode, ModelKey, TaskPriority, BreakdownTaskPlan } from '@/types';
import { APPROVAL_MODES, PRIORITIES, PRESET_TAGS, getTagColor } from '@/constants';
import { ModelSelector } from '@/components/atoms/ModelSelector';
import { Select } from '@/components/ui';
import { cn } from '@/lib/utils';

interface PlanTaskCardProps {
  index: number;
  task: BreakdownTaskPlan;
  agents: Agent[];
  totalTasks: number;
  onChange: (index: number, updated: BreakdownTaskPlan) => void;
  onDelete: (index: number) => void;
}

export function PlanTaskCard({ index, task, agents, totalTasks, onChange, onDelete }: PlanTaskCardProps) {
  const agent = agents.find((a) => a.id === task.agentId);

  const update = (partial: Partial<BreakdownTaskPlan>) => {
    onChange(index, { ...task, ...partial });
  };

  return (
    <div className="rounded-xl border border-white/[0.08] bg-[#08090e] p-3">
      {/* Header row */}
      <div className="mb-2 flex items-center gap-2">
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-amber-400/35 bg-amber-500/15 font-mono text-[9px] font-bold text-amber-300">
          {index + 1}
        </span>
        <input
          value={task.name}
          onChange={(e) => update({ name: e.target.value })}
          className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 font-mono text-xs font-semibold text-white outline-none hover:border-white/[0.1] focus:border-amber-400/60"
        />
        <button
          onClick={() => onDelete(index)}
          className="shrink-0 rounded-full p-1 text-zinc-500 transition-colors hover:bg-rose-500/15 hover:text-rose-300"
          title="Remove task"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      {/* Agent + Model row */}
      <div className="mb-2 space-y-1.5">
        <Select
          aria-label="Planned task agent"
          onChange={(e) => {
            const a = agents.find((ag) => ag.id === e.target.value);
            update({ agentId: e.target.value, model: a?.defaultModel ?? task.model });
          }}
          size="sm"
          value={task.agentId}
        >
          {agents.map((a) => (
            <option key={a.id} value={a.id}>{a.name}{a.title ? ` — ${a.title}` : ''}</option>
          ))}
        </Select>

        <ModelSelector
          onChange={(model) => update({ model })}
          size="sm"
          value={task.model}
        />
      </div>

      {/* Stage + Approval row */}
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1">
          <span className="font-mono text-[9px] text-zinc-500">Stage:</span>
          <div className="flex gap-0.5">
            {[0, 1, 2, 3, 4].map((s) => (
              <button
                key={s}
                onClick={() => update({ stage: s })}
                className={cn(
                  'flex h-5 w-5 items-center justify-center rounded-md font-mono text-[9px] font-semibold transition-all',
                  task.stage === s
                    ? 'border border-amber-400/40 bg-amber-500/15 text-amber-300'
                    : 'text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200',
                )}
              >
                {s + 1}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1">
          <span className="font-mono text-[9px] text-zinc-500">Approval:</span>
          <div className="flex gap-0.5">
            {APPROVAL_MODES.map((m) => (
              <button
                key={m}
                onClick={() => update({ approval: m as ApprovalMode })}
                className={cn(
                  'rounded-md px-1.5 py-0.5 font-mono text-[9px] transition-all',
                  task.approval === m
                    ? 'border border-amber-400/40 bg-amber-500/15 text-amber-300'
                    : 'text-zinc-500 hover:bg-white/[0.06] hover:text-zinc-200',
                )}
              >
                {m}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Dependencies */}
      {totalTasks > 1 && (
        <div className="mb-2">
          <span className="font-mono text-[9px] text-zinc-500">Depends on:</span>
          <div className="mt-0.5 flex flex-wrap gap-1">
            {Array.from({ length: totalTasks }, (_, i) => i)
              .filter((i) => i !== index)
              .map((i) => {
                const checked = task.dependsOn.includes(i);
                return (
                  <button
                    key={i}
                    onClick={() => {
                      update({
                        dependsOn: checked
                          ? task.dependsOn.filter((d) => d !== i)
                          : [...task.dependsOn, i],
                      });
                    }}
                    className={cn(
                      'rounded-md border px-1.5 py-0.5 font-mono text-[9px] transition-all',
                      checked
                        ? 'border-amber-400/50 bg-amber-500/15 text-amber-300'
                        : 'border-white/[0.08] bg-[#050609] text-zinc-500 hover:border-white/[0.2] hover:text-zinc-200',
                    )}
                  >
                    #{i + 1}
                  </button>
                );
              })}
          </div>
        </div>
      )}

      {/* Priority + Tags */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1">
          <span className="font-mono text-[9px] text-zinc-500">Priority:</span>
          {([null, ...PRIORITIES.map((p) => p.key)] as (TaskPriority | null)[]).map((p) => {
            const conf = p ? PRIORITIES.find((pr) => pr.key === p) : null;
            return (
              <button
                key={p ?? 'none'}
                onClick={() => update({ priority: p })}
                className={cn(
                  'rounded-md px-1.5 py-0.5 font-mono text-[9px] transition-all',
                  task.priority === p
                    ? conf ? 'bg-white/[0.06] font-semibold' : 'bg-white/[0.06] text-zinc-200'
                    : 'text-zinc-500 hover:bg-white/[0.05] hover:text-zinc-300',
                )}
                style={task.priority === p && conf ? { color: conf.color } : undefined}
              >
                {conf?.label ?? '-'}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tags */}
      <div className="mb-2 flex flex-wrap gap-1">
        {PRESET_TAGS.map((preset) => {
          const active = task.tags.includes(preset);
          const color = getTagColor(preset);
          return (
            <button
              key={preset}
              onClick={() =>
                update({
                  tags: active
                    ? task.tags.filter((t) => t !== preset)
                    : [...task.tags, preset],
                })
              }
              className={cn(
                'rounded-full border px-1.5 py-0.5 font-mono text-[8px] transition-all',
                active
                  ? 'font-semibold'
                  : 'border-white/[0.08] bg-[#050609] text-zinc-500 hover:border-white/[0.2] hover:text-zinc-300',
              )}
              style={
                active
                  ? { color, backgroundColor: color + '1A', borderColor: color + '55' }
                  : undefined
              }
            >
              {preset}
            </button>
          );
        })}
      </div>

      {/* Input prompt */}
      <textarea
        value={task.input}
        onChange={(e) => update({ input: e.target.value })}
        placeholder="Input prompt for this task..."
        rows={2}
        className="mb-1 w-full resize-none rounded-lg border border-white/[0.08] bg-[#050609] px-2.5 py-1.5 font-mono text-[10px] text-white placeholder:text-zinc-500 outline-none focus:border-amber-400/50"
      />

      {/* AI Rationale */}
      {task.rationale && (
        <div className="font-mono text-[9px] italic text-zinc-500">
          AI: {task.rationale}
        </div>
      )}
    </div>
  );
}
