import { useEffect, useState, type JSX } from 'react';
import type { Agent, ModelKey } from '@/types';
import { AVATAR_SEED_PRESETS } from '@/constants';
import {
  Button,
  Input,
  Modal,
  Textarea,
} from '@/components/ui';
import { CrewAvatar } from '@/components/atoms/CrewAvatar';
import { ModelSelector } from '@/components/atoms/ModelSelector';
import { StreamKineticGlyph, inferKineticKind } from '@/components/factory/StreamKineticGlyph';
import { cn } from '@/lib/utils';

interface AgentDraft {
  defaultModel: ModelKey;
  escalationModel: ModelKey | null;
  icon: string;
  title: string;
  avatarSeed: string;
  name: string;
  prompt: string;
}

interface AgentEditModalProps {
  agent: Agent;
  onClose: () => void;
  onDelete: (id: string) => void;
  onSave: (id: string, draft: AgentDraft) => Promise<void>;
  saving: boolean;
}

export function AgentEditModal({
  agent,
  onClose,
  onDelete,
  onSave,
  saving,
}: AgentEditModalProps): JSX.Element {
  const [draft, setDraft] = useState<AgentDraft>({
    defaultModel: agent.defaultModel,
    escalationModel: agent.escalationModel ?? null,
    icon: agent.icon,
    title: agent.title,
    avatarSeed: agent.avatarSeed,
    name: agent.name,
    prompt: agent.prompt,
  });

  useEffect(() => {
    setDraft({
      defaultModel: agent.defaultModel,
      escalationModel: agent.escalationModel ?? null,
      icon: agent.icon,
      title: agent.title,
      avatarSeed: agent.avatarSeed,
      name: agent.name,
      prompt: agent.prompt,
    });
  }, [agent]);

  const isDirty =
    agent.name !== draft.name ||
    agent.icon !== draft.icon ||
    agent.title !== draft.title ||
    agent.avatarSeed !== draft.avatarSeed ||
    agent.defaultModel !== draft.defaultModel ||
    (agent.escalationModel ?? null) !== (draft.escalationModel ?? null) ||
    agent.prompt !== draft.prompt;

  const kineticKind = inferKineticKind({
    name: `${draft.name} ${draft.title}`,
    agentId: agent.id,
  });

  return (
    <Modal
      accentRgb={[245, 158, 11]}
      className="max-w-[700px]"
      eyebrow="Autonomous Workforce // Crew Config"
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open
      title={
        <span className="inline-flex items-center gap-2.5">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-amber-400/30 bg-amber-500/10">
            <StreamKineticGlyph color="#fcd34d" kind={kineticKind} />
          </span>
          <CrewAvatar seed={draft.avatarSeed || draft.name} size="sm" />
          <span>{draft.name || 'Edit Crew Member'}</span>
        </span>
      }
      footer={
        <div className="flex items-center justify-between">
          <Button onClick={() => onDelete(agent.id)} size="sm" variant="danger">
            Delete
          </Button>
          <div className="flex items-center gap-2">
            <Button onClick={onClose} size="sm" variant="ghost">
              Cancel
            </Button>
            <Button
              disabled={!isDirty || saving}
              onClick={() => void onSave(agent.id, draft)}
              size="sm"
              variant="primary"
            >
              {saving ? 'Saving...' : 'Save Changes'}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-5">
        {/* ── Avatar Preview + Picker ── */}
        <div className="rounded-xl border border-white/[0.08] bg-[#08090e] p-4">
          <p className="mb-2.5 font-mono text-[10px] tracking-[0.14em] text-zinc-500 uppercase">
            Crew Signature
          </p>
          <div className="flex items-start gap-4">
            <div className="flex flex-col items-center gap-1.5">
              <CrewAvatar
                className="ring-2 ring-white/[0.12]"
                seed={draft.avatarSeed || draft.name}
                size="lg"
              />
              <span className="font-mono text-[9px] text-zinc-500">preview</span>
            </div>
            <div className="flex-1">
              <div className="flex flex-wrap gap-1.5">
                {AVATAR_SEED_PRESETS.map((seed) => (
                  <button
                    className={cn(
                      'cursor-pointer rounded-lg border p-1 transition-all',
                      draft.avatarSeed === seed
                        ? 'border-amber-400/70 bg-amber-500/15 shadow-[0_0_12px_rgba(245,158,11,0.18)]'
                        : 'border-white/[0.08] bg-[#050609] hover:border-white/[0.22]',
                    )}
                    key={seed}
                    onClick={() => setDraft((prev) => ({ ...prev, avatarSeed: seed }))}
                    title={seed}
                    type="button"
                  >
                    <CrewAvatar seed={seed} size="xs" />
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* ── Name + Title ── */}
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <label
              className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase"
              htmlFor="modal-agent-name"
            >
              Crew Name
            </label>
            <Input
              id="modal-agent-name"
              onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
              placeholder="e.g. Atlas, Nova..."
              value={draft.name}
            />
          </div>
          <div>
            <label
              className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase"
              htmlFor="modal-agent-title"
            >
              Title
            </label>
            <Input
              id="modal-agent-title"
              onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
              placeholder="e.g. Senior Developer"
              value={draft.title}
            />
          </div>
        </div>

        {/* ── Default Model + Escalation Model (Self-Healer) ── */}
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <p className="mb-1.5 font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
              Default Model
            </p>
            <ModelSelector
              onChange={(model) => setDraft((prev) => ({ ...prev, defaultModel: model }))}
              value={draft.defaultModel}
            />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <p className="font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase">
                Escalation Model (Self-Heal)
              </p>
              {draft.escalationModel && (
                <button
                  className="cursor-pointer font-mono text-[9.5px] text-zinc-500 transition hover:text-rose-300"
                  onClick={() => setDraft((prev) => ({ ...prev, escalationModel: null }))}
                  type="button"
                >
                  Clear
                </button>
              )}
            </div>
            <ModelSelector
              onChange={(model) => setDraft((prev) => ({ ...prev, escalationModel: model }))}
              value={draft.escalationModel ?? ''}
            />
          </div>
        </div>

        {/* ── Job Description (System Prompt) ── */}
        <div>
          <label
            className="mb-1.5 block font-mono text-[10px] tracking-[0.14em] text-zinc-400 uppercase"
            htmlFor="modal-agent-prompt"
          >
            Job Description (System Prompt)
          </label>
          <Textarea
            id="modal-agent-prompt"
            onChange={(e) => setDraft((prev) => ({ ...prev, prompt: e.target.value }))}
            resize="vertical"
            rows={8}
            size="md"
            value={draft.prompt}
          />
          <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-zinc-500">
            <span>
              ID: <span className="text-zinc-300">{agent.id}</span>
            </span>
            <span>{draft.prompt.length.toLocaleString()} chars</span>
          </div>
        </div>
      </div>
    </Modal>
  );
}
