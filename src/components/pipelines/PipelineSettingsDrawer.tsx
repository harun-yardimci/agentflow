import { useState, useEffect, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Pipeline } from '@/types';
import { Field } from '@/components/atoms/Field';
import { Button } from '@/components/atoms/Button';
import { DirectoryPicker } from '@/components/atoms/DirectoryPicker';
import { Modal } from '@/components/ui';
import * as api from '@/lib/api';

/* ─── Markdown Textarea with Preview Toggle ─── */

function MarkdownField({
  label,
  value,
  onChange,
  placeholder,
  rows,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  rows: number;
}) {
  const [preview, setPreview] = useState(false);

  return (
    <Field label={label}>
      <div className="space-y-1">
        <div className="flex items-center justify-end gap-1">
          <button
            className={`rounded-full px-2.5 py-0.5 font-mono text-[9px] transition-colors ${!preview ? 'bg-white/[0.12] text-white' : 'text-zinc-500 hover:text-zinc-300'}`}
            onClick={() => setPreview(false)}
          >
            Edit
          </button>
          <button
            className={`rounded-full px-2.5 py-0.5 font-mono text-[9px] transition-colors ${preview ? 'bg-white/[0.12] text-white' : 'text-zinc-500 hover:text-zinc-300'}`}
            onClick={() => setPreview(true)}
          >
            Preview
          </button>
        </div>
        {preview ? (
          <div className="min-h-[100px] rounded-xl border border-white/[0.08] bg-[#08090e] p-3">
            {value.trim() ? (
              <div className="prose-invert prose-sm max-w-none font-mono text-[11px] leading-relaxed text-zinc-300 [&_pre]:rounded-md [&_pre]:bg-black/60 [&_pre]:p-2 [&_code]:text-amber-300 [&_h1]:text-sm [&_h2]:text-xs [&_a]:text-sky-400">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{value}</ReactMarkdown>
              </div>
            ) : (
              <p className="font-mono text-[11px] text-zinc-500 italic">No content</p>
            )}
          </div>
        ) : (
          <textarea
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            rows={rows}
            className="w-full resize-y rounded-xl border border-white/[0.1] bg-[#08090e] px-3 py-2 font-mono text-[11px] leading-relaxed text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-amber-400/60"
          />
        )}
      </div>
    </Field>
  );
}

/* ─── Main Component ─── */

interface PipelineSettingsDrawerProps {
  pipeline: Pipeline;
  onClose: () => void;
  onUpdated: () => void;
  onDelete: () => void;
}

export function PipelineSettingsDrawer({ pipeline, onClose, onUpdated, onDelete }: PipelineSettingsDrawerProps) {
  const [name, setName] = useState(pipeline.name);
  const [description, setDescription] = useState(pipeline.description);
  const [rules, setRules] = useState(pipeline.rules);
  const [workingDir, setWorkingDir] = useState(pipeline.workingDir ?? '');
  const [gitBranch, setGitBranch] = useState(pipeline.gitBranch ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sync when pipeline changes
  useEffect(() => {
    setName(pipeline.name);
    setDescription(pipeline.description);
    setRules(pipeline.rules);
    setWorkingDir(pipeline.workingDir ?? '');
    setGitBranch(pipeline.gitBranch ?? '');
  }, [
    pipeline.description,
    pipeline.gitBranch,
    pipeline.id,
    pipeline.name,
    pipeline.rules,
    pipeline.workingDir,
  ]);

  const normalizedName = name.trim();
  const normalizedDescription = description.trim();
  const normalizedRules = rules.trim();
  const normalizedWorkingDir = workingDir.trim();
  const normalizedGitBranch = gitBranch.trim() || null;

  const hasChanges =
    normalizedName !== pipeline.name ||
    normalizedDescription !== pipeline.description ||
    normalizedRules !== pipeline.rules ||
    normalizedWorkingDir !== (pipeline.workingDir ?? '') ||
    normalizedGitBranch !== (pipeline.gitBranch ?? null);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      const payload: Parameters<typeof api.updatePipeline>[1] = {};

      if (normalizedName !== pipeline.name) payload.name = normalizedName;
      if (normalizedDescription !== pipeline.description) {
        payload.description = normalizedDescription;
      }
      if (normalizedRules !== pipeline.rules) payload.rules = normalizedRules;
      if (!normalizedWorkingDir) {
        throw new Error('Working directory is required');
      }
      if (normalizedWorkingDir !== (pipeline.workingDir ?? '')) {
        payload.workingDir = normalizedWorkingDir;
      }
      if (normalizedGitBranch !== (pipeline.gitBranch ?? null)) {
        payload.gitBranch = normalizedGitBranch;
      }

      await api.updatePipeline(pipeline.id, payload);
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  }, [
    normalizedDescription,
    normalizedGitBranch,
    normalizedName,
    normalizedRules,
    normalizedWorkingDir,
    onUpdated,
    pipeline.description,
    pipeline.gitBranch,
    pipeline.id,
    pipeline.name,
    pipeline.rules,
    pipeline.workingDir,
  ]);

  return (
    <Modal
      accentRgb={[245, 158, 11]}
      className="max-w-[700px]"
      description="Configure working directory, default code line, description, and agent rules."
      eyebrow="Factory Configuration"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            onClick={handleSave}
            disabled={!hasChanges || saving || !normalizedName || !normalizedWorkingDir}
          >
            {saving ? 'Saving...' : 'Save Changes'}
          </Button>
        </div>
      }
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open
      title="Factory Settings"
    >
      <div>
        <Field label="Name">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-lg border border-white/[0.1] bg-[#08090e] px-3 py-2.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-amber-400/60"
          />
        </Field>

        <Field label="Working Directory">
          <DirectoryPicker
            value={workingDir}
            onChange={setWorkingDir}
            placeholder="Select project directory"
          />
          <div className="mt-1 font-mono text-[9px] text-zinc-500">
            All tasks will execute in this directory.
          </div>
        </Field>

        <Field label="Default Code Line">
          <input
            value={gitBranch}
            onChange={(e) => setGitBranch(e.target.value)}
            placeholder="main"
            className="w-full rounded-lg border border-white/[0.1] bg-[#08090e] px-3 py-2.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-amber-400/60"
          />
          <div className="mt-1 font-mono text-[9px] text-zinc-500">
            New isolated workspaces start from this branch when the task does
            not continue another code line. Leave it empty to auto-try
            <span className="text-zinc-300"> main </span>
            and then
            <span className="text-zinc-300"> master</span>.
          </div>
        </Field>

        <MarkdownField
          label="Description"
          value={description}
          onChange={setDescription}
          placeholder="Project description — supports **markdown**"
          rows={6}
        />

        <MarkdownField
          label="Rules & Constraints"
          value={rules}
          onChange={setRules}
          placeholder="Rules for agents — supports **markdown**, lists, code blocks"
          rows={8}
        />

        {error && (
          <div className="mb-3 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 font-mono text-[10px] text-rose-300">
            {error}
          </div>
        )}

        {/* Danger Zone */}
        <div className="mt-6 rounded-xl border border-rose-500/25 bg-rose-500/[0.06] p-4">
          <h3 className="font-mono text-[11px] font-semibold text-rose-300">Danger Zone</h3>
          <p className="mt-1 font-mono text-[10px] text-zinc-400">
            Permanently delete this factory and all its tasks.
          </p>
          <Button
            variant="danger"
            onClick={onDelete}
            className="mt-3"
          >
            Delete Factory
          </Button>
        </div>
      </div>
    </Modal>
  );
}
