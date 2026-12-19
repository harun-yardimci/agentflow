import type { JSX } from 'react';
import type { Agent, ModelKey } from '@/types';
import { useModels } from '@/context/ModelContext';
import { Badge, Button, Card, CardBody, StatusDot } from '@/components/ui';
import { CrewAvatar } from '@/components/atoms/CrewAvatar';
import {
  CardEdgeRail,
  StreamKineticGlyph,
  inferKineticKind,
} from '@/components/factory/StreamKineticGlyph';
import { cn } from '@/lib/utils';

export interface AgentMetrics {
  activeTaskCount: number;
  completedTaskCount: number;
  failedTaskCount: number;
  totalTaskCount: number;
}

interface AgentCardProps {
  agent: Agent;
  isSelected: boolean;
  layout: 'card' | 'row';
  metrics: AgentMetrics;
  onEdit: (agentId: string) => void;
  onQuickAssign?: (agentId: string, model: ModelKey) => void;
}

function modelTone(model: ModelKey): 'accent' | 'info' | 'success' | 'violet' {
  const provider = model.split(':')[0];
  if (provider === 'claude') return 'accent';
  if (provider === 'gemini') return 'info';
  if (provider === 'antigravity') return 'violet';
  return 'success';
}

function statusTone(activeTaskCount: number): 'success' | 'neutral' {
  return activeTaskCount > 0 ? 'success' : 'neutral';
}

function statusText(activeTaskCount: number): string {
  return activeTaskCount > 0 ? 'Active' : 'Idle';
}

export function AgentCard({
  agent,
  isSelected,
  layout,
  metrics,
  onEdit,
  onQuickAssign,
}: AgentCardProps): JSX.Element {
  const { getModel } = useModels();
  const currentModel = getModel(agent.defaultModel);
  const avatarSeed = agent.avatarSeed || agent.name;
  const kineticKind = inferKineticKind({
    name: `${agent.name} ${agent.title ?? ''}`,
    agentId: agent.id,
  });
  const isEnergized = metrics.activeTaskCount > 0;
  const accentRgb: [number, number, number] = isEnergized
    ? [16, 185, 129]
    : kineticKind === 'qa'
      ? [244, 63, 94]
      : kineticKind === 'frontend'
        ? [56, 189, 248]
        : kineticKind === 'backend'
          ? [16, 185, 129]
          : [245, 158, 11];
  const accentHex = isEnergized
    ? '#6ee7b7'
    : kineticKind === 'qa'
      ? '#fda4af'
      : kineticKind === 'frontend'
        ? '#7dd3fc'
        : kineticKind === 'backend'
          ? '#6ee7b7'
          : '#fcd34d';

  if (layout === 'row') {
    return (
      <div
        className={cn(
          'relative grid grid-cols-[minmax(0,2fr)_minmax(0,0.8fr)_minmax(0,1fr)_minmax(0,1fr)_auto] '
            + 'items-center gap-3 overflow-hidden border-b border-white/[0.05] py-3 pr-4 pl-5 text-[11px] '
            + 'transition-colors hover:bg-white/[0.025]',
          isSelected && 'bg-white/[0.04]',
        )}
      >
        <CardEdgeRail energized={isEnergized} rgb={accentRgb} steady={!isEnergized} />
        <button
          className="flex min-w-0 items-center gap-3 text-left"
          onClick={() => onEdit(agent.id)}
          type="button"
        >
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
            style={{
              backgroundColor: `rgba(${accentRgb.join(',')}, 0.1)`,
              borderColor: `rgba(${accentRgb.join(',')}, 0.25)`,
            }}
          >
            <StreamKineticGlyph color={accentHex} energized={isEnergized} kind={kineticKind} />
          </div>
          <CrewAvatar seed={avatarSeed} size="sm" />
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-zinc-100">{agent.name}</p>
            <p className="truncate font-mono text-[10px] text-zinc-500">
              {agent.title || agent.id}
            </p>
          </div>
        </button>

        <div className="flex items-center gap-2">
          <StatusDot tone={metrics.activeTaskCount > 0 ? 'active' : 'idle'} />
          <Badge size="sm" tone={statusTone(metrics.activeTaskCount)}>
            {statusText(metrics.activeTaskCount)}
          </Badge>
        </div>

        <div className="flex items-center gap-2">
          {currentModel ? (
            <span
              className="inline-flex shrink-0 rounded px-2 py-0.5 font-mono text-[10px] font-bold"
              style={{ color: currentModel.color, backgroundColor: currentModel.bg }}
            >
              {currentModel.label}
            </span>
          ) : (
            <Badge size="sm" tone={modelTone(agent.defaultModel)}>
              {agent.defaultModel}
            </Badge>
          )}
          {onQuickAssign && (
            <Button
              className="h-6 px-2 text-[10px]"
              onClick={() => {
                const provider = agent.defaultModel.split(':')[0];
                const nextModel: ModelKey =
                  provider === 'claude'
                    ? 'gemini:4-neon'
                    : provider === 'gemini'
                      ? 'codex:gpt-6.2-sol'
                      : provider === 'codex'
                        ? 'antigravity:gemini-4-neon'
                        : 'claude:sonnet';
                onQuickAssign(agent.id, nextModel);
              }}
              size="sm"
              variant="ghost"
            >
              cycle
            </Button>
          )}
        </div>

        <div className="font-mono text-[11px] text-text-secondary">
          {metrics.completedTaskCount} done / {metrics.totalTaskCount}
        </div>

        <Button onClick={() => onEdit(agent.id)} size="sm" variant="secondary">
          Edit
        </Button>
      </div>
    );
  }

  return (
    <Card className={cn('relative overflow-hidden pl-1.5', isSelected && 'border-amber-400/50')} variant="interactive">
      <CardEdgeRail energized={isEnergized} rgb={accentRgb} />
      <CardBody className="space-y-3">
        <button
          className="flex w-full items-start gap-3 text-left"
          onClick={() => onEdit(agent.id)}
          type="button"
        >
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
            style={{
              backgroundColor: `rgba(${accentRgb.join(',')}, 0.1)`,
              borderColor: `rgba(${accentRgb.join(',')}, 0.25)`,
            }}
          >
            <StreamKineticGlyph color={accentHex} energized={isEnergized} kind={kineticKind} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-zinc-100">{agent.name}</p>
            <p className="truncate font-mono text-[10px] text-zinc-500">
              {agent.title || agent.id}
            </p>
          </div>
          <Badge size="sm" tone={statusTone(metrics.activeTaskCount)}>
            <StatusDot className="mr-0.5" size="sm" tone={metrics.activeTaskCount > 0 ? 'active' : 'idle'} />
            {statusText(metrics.activeTaskCount)}
          </Badge>
        </button>

        <div className="flex items-center justify-between gap-2">
          {currentModel ? (
            <span
              className="inline-flex shrink-0 rounded px-2 py-0.5 font-mono text-[10px] font-bold"
              style={{ color: currentModel.color, backgroundColor: currentModel.bg }}
            >
              {currentModel.label}
            </span>
          ) : (
            <Badge size="sm" tone={modelTone(agent.defaultModel)}>
              {agent.defaultModel}
            </Badge>
          )}
          <span className="font-mono text-[10px] text-text-secondary">
            {metrics.completedTaskCount}/{metrics.totalTaskCount} tasks
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 rounded-md border border-border-subtle bg-surface-2 px-2.5 py-2">
          <div>
            <p className="font-mono text-[9px] uppercase tracking-wide text-text-muted">Active</p>
            <p className="font-mono text-[11px] font-semibold text-text-primary">{metrics.activeTaskCount}</p>
          </div>
          <div>
            <p className="font-mono text-[9px] uppercase tracking-wide text-text-muted">Errors</p>
            <p className="font-mono text-[11px] font-semibold text-accent-red">{metrics.failedTaskCount}</p>
          </div>
        </div>

        <Button className="w-full" onClick={() => onEdit(agent.id)} size="sm" variant="secondary">
          Open Crew Member
        </Button>
      </CardBody>
    </Card>
  );
}
