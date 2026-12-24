import { useCallback, useEffect, useState } from 'react';
import type { DeployConfig, Deployment } from '@/types';
import * as api from '@/lib/api';
import { cn } from '@/lib/utils';
import { CardEdgeRail } from './StreamKineticGlyph';

const EMPTY: DeployConfig = { command: '', healthUrl: '', healthText: '', autoDeploy: false };
const LABELS: Record<Deployment['status'], string> = {
  queued: 'Queued',
  deploying: 'Deploying',
  checking: 'Checking',
  rolling_back: 'Rolling back',
  healthy: 'Healthy',
  failed: 'Failed',
  rolled_back: 'Rolled back',
  down: 'Down',
  unknown: 'Interrupted',
};
const INPUT = 'w-full rounded-lg border border-white/10 bg-[#040508] px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 outline-none focus:border-sky-400/50';

export function DeployPanel({ pipelineId }: { pipelineId: string }) {
  const [saved, setSaved] = useState<DeployConfig | null>(null);
  const [draft, setDraft] = useState<DeployConfig | null>(null);
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api.fetchDeployments(pipelineId);
      setSaved(data.config);
      setDeployments(data.deployments);
    } catch { /* keep the last known state */ }
  }, [pipelineId]);

  const active = deployments.some((item) => !item.finishedAt);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), active ? 2_000 : 10_000);
    return () => clearInterval(timer);
  }, [load, active]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  const save = (config: DeployConfig) => run(async () => {
    await api.saveDeployConfig(pipelineId, config);
    setDraft(null);
  });
  const form = draft ?? (saved ? null : EMPTY);

  return (
    <section aria-label="Deployment" className="reactor-card relative space-y-4 overflow-hidden rounded-xl py-5 pr-5 pl-6">
      <CardEdgeRail energized={active} rgb={[245, 158, 11]} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-display text-sm font-semibold text-white">Deployment</h3>
          {saved && !form && (
            <p className="mt-1 truncate font-mono text-xs text-zinc-400">
              {saved.command}
              <span className="mx-2 text-zinc-600">|</span>
              {saved.healthUrl}
            </p>
          )}
        </div>
        {saved && !form && (
          <div className="flex flex-wrap items-center gap-3">
            <label
              className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300"
              title="Applies to PRs that AgentFlow follows. Choose what it does with them in 'After opening' above."
            >
              <input
                checked={saved.autoDeploy}
                className="h-3.5 w-3.5 cursor-pointer accent-amber-400"
                disabled={busy}
                onChange={(e) => void save({ ...saved, autoDeploy: e.target.checked })}
                type="checkbox"
              />
              Deploy after merge
            </label>
            <button
              className="cursor-pointer rounded-full border border-white/10 px-4 py-1.5 text-xs text-zinc-200 transition hover:bg-white/10"
              onClick={() => setDraft(saved)}
              type="button"
            >
              Edit
            </button>
            <button
              className="cursor-pointer rounded-full bg-amber-500 px-4 py-1.5 text-xs font-semibold text-black transition hover:bg-amber-400 disabled:cursor-default disabled:opacity-50"
              disabled={busy || active}
              onClick={() => void run(() => api.startDeployment(pipelineId))}
              title="Deploys the current base branch"
              type="button"
            >
              {active ? 'Deploying...' : 'Deploy now'}
            </button>
          </div>
        )}
      </div>

      {form && (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save(form);
          }}
        >
          <label className="block space-y-1.5 text-xs text-zinc-300">
            <span>Deploy command</span>
            <input
              className={INPUT}
              onChange={(e) => setDraft({ ...form, command: e.target.value })}
              placeholder="npm ci && npx wrangler deploy"
              required
              value={form.command}
            />
            <span className="block text-zinc-500">
              Runs on this computer in a clean, temporary checkout of the base branch. Files that Git ignores are not in it:
              copy them from <code>$PROJECT_DIR</code>. <code>$DEPLOY_COMMIT</code> is the commit.
            </span>
          </label>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="block space-y-1.5 text-xs text-zinc-300">
              <span>Health URL</span>
              <input
                className={INPUT}
                onChange={(e) => setDraft({ ...form, healthUrl: e.target.value })}
                placeholder="https://example.com/health"
                required
                type="url"
                value={form.healthUrl}
              />
            </label>
            <label className="block space-y-1.5 text-xs text-zinc-300">
              <span>Expected text (optional)</span>
              <input
                className={INPUT}
                onChange={(e) => setDraft({ ...form, healthText: e.target.value })}
                placeholder="{commit}"
                value={form.healthText}
              />
              <span className="block text-zinc-500">
                <code>{'{commit}'}</code> is the short commit hash. Use it if your page shows its version.
              </span>
            </label>
          </div>
          <p className="text-xs text-zinc-500">
            If the site is not healthy within 3 minutes, the last healthy version is deployed again. Database changes are not undone.
          </p>
          <div className="flex gap-2">
            <button
              className="cursor-pointer rounded-full bg-amber-500 px-4 py-1.5 text-xs font-semibold text-black transition hover:bg-amber-400 disabled:opacity-50"
              disabled={busy}
              type="submit"
            >
              Save
            </button>
            {saved && (
              <button
                className="cursor-pointer rounded-full border border-white/10 px-4 py-1.5 text-xs text-zinc-200 transition hover:bg-white/10"
                onClick={() => setDraft(null)}
                type="button"
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      )}

      {error && <p className="text-xs text-rose-300" role="alert">{error}</p>}

      {deployments.length > 0 && (
        <ul className="divide-y divide-white/5 border-t border-white/5">
          {deployments.slice(0, 5).map((item) => (
            <li key={item.id}>
              <details className="group">
                <summary className="flex cursor-pointer list-none items-center gap-3 py-2.5 text-xs">
                  <span
                    className={cn(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      item.status === 'healthy' ? 'bg-emerald-400'
                        : !item.finishedAt ? 'bg-sky-400'
                          : item.status === 'down' || item.status === 'unknown' ? 'bg-rose-400' : 'bg-amber-400',
                    )}
                  />
                  <span className="w-20 shrink-0 text-zinc-200">{LABELS[item.status]}</span>
                  <span className="min-w-0 flex-1 text-zinc-400">{item.detail}</span>
                  <time className="shrink-0 font-mono text-zinc-500" dateTime={item.createdAt}>
                    {new Date(item.createdAt).toLocaleString()}
                  </time>
                </summary>
                <pre className="mb-3 max-h-48 overflow-auto rounded-lg bg-black/60 p-3 font-mono text-[11px] whitespace-pre-wrap text-zinc-300">
                  {item.output || 'No output yet.'}
                </pre>
              </details>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
