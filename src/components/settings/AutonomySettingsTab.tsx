import { useCallback, useEffect, useState, type JSX } from 'react';
import type {
  GuardrailPolicy,
  PlaybookCategory,
  PlaybookEntry,
  PolicyAction,
  SandboxStatus,
  WebhookDelivery,
} from '@/types';
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Input,
  Select,
  Textarea,
  ToggleSwitch,
} from '@/components/ui';
import * as api from '@/lib/api';

interface AutonomySettingsTabProps {
  settings: Record<string, string>;
  updateField: (key: string, value: string) => void;
}

const POLICY_ACTIONS: PolicyAction[] = ['allow', 'warn', 'require_approval', 'block'];
const PLAYBOOK_CATEGORIES: PlaybookCategory[] = ['lesson', 'style', 'fix', 'architecture', 'security'];

export function AutonomySettingsTab({
  settings,
  updateField,
}: AutonomySettingsTabProps): JSX.Element {
  const [playbooks, setPlaybooks] = useState<PlaybookEntry[]>([]);
  const [policies, setPolicies] = useState<GuardrailPolicy[]>([]);
  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatus | null>(null);
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState<PlaybookCategory>('lesson');
  const [newTrigger, setNewTrigger] = useState('*');
  const [newGuidance, setNewGuidance] = useState('');
  const [addingPb, setAddingPb] = useState(false);
  const [refreshingSandbox, setRefreshingSandbox] = useState(false);
  const [showWebhookSecret, setShowWebhookSecret] = useState(false);

  const adaptiveRouting = settings.adaptive_model_routing === 'true';
  const sandboxEnabled = settings.sandbox_enabled === 'true';
  const webhookAutoStart = settings.webhook_auto_start !== 'false';
  const appPort = settings.port ?? '3100';

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [pbs, pols, sbx, whs] = await Promise.all([
        api.fetchPlaybooks(),
        api.fetchGuardrailPolicies(),
        api.fetchSandboxStatus().catch(() => null),
        api.fetchWebhookDeliveries().catch(() => []),
      ]);
      setPlaybooks(pbs);
      setPolicies(pols);
      setSandboxStatus(sbx);
      setDeliveries(whs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load autonomy controls');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleAddPlaybook = async () => {
    if (!newTitle.trim() || !newGuidance.trim()) return;
    setAddingPb(true);
    try {
      const created = await api.createPlaybook({
        title: newTitle.trim(),
        category: newCategory,
        triggerPattern: newTrigger.trim() || '*',
        guidance: newGuidance.trim(),
      });
      setPlaybooks((prev) => [created, ...prev]);
      setNewTitle('');
      setNewTrigger('*');
      setNewGuidance('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create playbook');
    } finally {
      setAddingPb(false);
    }
  };

  const handleTogglePlaybook = async (pb: PlaybookEntry) => {
    try {
      const updated = await api.updatePlaybook(pb.id, { enabled: !pb.enabled });
      setPlaybooks((prev) => prev.map((item) => (item.id === pb.id ? updated : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update playbook');
    }
  };

  const handleDeletePlaybook = async (id: string) => {
    try {
      await api.deletePlaybook(id);
      setPlaybooks((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete playbook');
    }
  };

  const handleRefreshSandbox = async () => {
    setRefreshingSandbox(true);
    setError(null);
    try {
      const sbx = await api.fetchSandboxStatus(true);
      setSandboxStatus(sbx);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh Docker status');
    } finally {
      setRefreshingSandbox(false);
    }
  };

  const handlePolicyChange = async (
    policy: GuardrailPolicy,
    patch: Partial<{ action: PolicyAction; enabled: boolean }>,
  ) => {
    try {
      const updated = await api.updateGuardrailPolicy(policy.id, patch);
      setPolicies((prev) => prev.map((item) => (item.id === policy.id ? updated : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update policy');
    }
  };

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Adaptive Model Router */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">Adaptive Model Routing</h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                Automatically routes routine tasks to fast/low-cost models and architecture/security/self-heal tasks to deep-reasoning models within the chosen provider family.
              </p>
            </div>
            <Badge tone={adaptiveRouting ? 'success' : 'neutral'}>
              {adaptiveRouting ? 'Active' : 'Off'}
            </Badge>
          </div>
        </CardHeader>
        <CardBody>
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="font-mono text-xs font-medium text-zinc-200">
                Enable Complexity &amp; Budget-Aware Routing
              </div>
              <p className="text-xs text-zinc-400">
                Also downgrades routine tasks when factory budget usage crosses 75%. Click &quot;Save Changes&quot; above to persist.
              </p>
            </div>
            <ToggleSwitch
              checked={adaptiveRouting}
              onChange={() => updateField('adaptive_model_routing', adaptiveRouting ? 'false' : 'true')}
            />
          </div>
        </CardBody>
      </Card>

      {/* Risk-Based Guardrail Policies */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">
                Risk-Based Guardrail Policies ({policies.length})
              </h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                Inspects task briefs before execution so risky operations pause for human approval in Attention Inbox even in Autopilot mode.
              </p>
            </div>
          </div>
        </CardHeader>
        <CardBody className="space-y-2.5">
          {loading ? (
            <p className="font-mono text-xs text-zinc-500">Loading guardrail policies...</p>
          ) : (
            policies.map((policy) => (
              <div
                key={policy.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-[#050609] px-3.5 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-white">{policy.name}</span>
                    <Badge size="sm" tone="neutral">{policy.category}</Badge>
                  </div>
                  <p className="mt-0.5 text-[11px] text-zinc-400">{policy.description}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2.5">
                  <div className="w-40">
                    <Select
                      aria-label={`Action for ${policy.name}`}
                      onChange={(e) => {
                        void handlePolicyChange(policy, { action: e.target.value as PolicyAction });
                      }}
                      size="sm"
                      value={policy.action}
                    >
                      {POLICY_ACTIONS.map((act) => (
                        <option key={act} value={act}>
                          {act.replace('_', ' ')}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <ToggleSwitch
                    checked={policy.enabled}
                    onChange={() => void handlePolicyChange(policy, { enabled: !policy.enabled })}
                  />
                </div>
              </div>
            ))
          )}
        </CardBody>
      </Card>

      {/* Cross-Project Episodic Playbook Memory */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">
                Cross-Project Playbook Memory ({playbooks.length})
              </h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                Verified engineering rules and auto-distilled self-healing lessons injected automatically into matching future tasks across all factories.
              </p>
            </div>
          </div>
        </CardHeader>
        <CardBody className="space-y-4">
          <div className="space-y-2 rounded-xl border border-white/[0.08] bg-[#050609] p-3.5">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Input
                aria-label="Playbook title"
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Rule title (e.g. Always close CLI stdin)"
                size="sm"
                value={newTitle}
              />
              <Select
                aria-label="Playbook category"
                onChange={(e) => setNewCategory(e.target.value as PlaybookCategory)}
                size="sm"
                value={newCategory}
              >
                {PLAYBOOK_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </Select>
              <Input
                aria-label="Trigger keywords"
                onChange={(e) => setNewTrigger(e.target.value)}
                placeholder="Triggers: * or react, vitest"
                size="sm"
                value={newTrigger}
              />
            </div>
            <Textarea
              aria-label="Playbook guidance"
              onChange={(e) => setNewGuidance(e.target.value)}
              placeholder="Concise actionable guidance for agents..."
              rows={2}
              value={newGuidance}
            />
            <div className="flex justify-end">
              <Button
                disabled={addingPb || !newTitle.trim() || !newGuidance.trim()}
                onClick={() => void handleAddPlaybook()}
                size="sm"
                variant="primary"
              >
                {addingPb ? 'Saving...' : '+ Add Playbook Rule'}
              </Button>
            </div>
          </div>

          {playbooks.length === 0 ? (
            <p className="rounded-xl border border-dashed border-white/[0.08] bg-[#050609] py-6 text-center font-mono text-xs text-zinc-500">
              No playbooks yet. Add permanent engineering rules above or let Self-Healing auto-distill lessons from recoveries.
            </p>
          ) : (
            <div className="space-y-2">
              {playbooks.map((pb) => (
                <div
                  key={pb.id}
                  className="flex items-start justify-between gap-3 rounded-xl border border-white/[0.07] bg-[#050609] px-3.5 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-white">{pb.title}</span>
                      <Badge size="sm" tone="info">{pb.category}</Badge>
                      <span className="font-mono text-[10px] text-zinc-500">
                        trigger: {pb.triggerPattern} · used {pb.usageCount}x
                      </span>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-zinc-400">{pb.guidance}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <ToggleSwitch
                      checked={pb.enabled}
                      onChange={() => void handleTogglePlaybook(pb)}
                    />
                    <Button
                      onClick={() => void handleDeletePlaybook(pb.id)}
                      size="sm"
                      variant="ghost"
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Ephemeral Docker Sandbox */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">Ephemeral Docker Sandbox</h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                Runs shell verification commands inside disposable hardened containers (--cap-drop ALL, --read-only /tmp tmpfs, CPU/RAM/network limits). Falls back cleanly to host worktree if Docker is offline.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Badge tone={sandboxStatus?.available ? 'success' : 'neutral'}>
                {sandboxStatus?.available
                  ? `Docker ${sandboxStatus.dockerVersion ?? 'ready'}`
                  : 'Docker Unavailable'}
              </Badge>
              <Button
                disabled={refreshingSandbox}
                onClick={() => void handleRefreshSandbox()}
                size="sm"
                variant="ghost"
              >
                {refreshingSandbox ? 'Checking...' : 'Refresh'}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardBody className="space-y-3">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="font-mono text-xs font-medium text-zinc-200">
                Enable Container Sandbox Isolation
              </div>
              <p className="text-xs text-zinc-400">
                {sandboxStatus?.available
                  ? 'Docker daemon detected. Save Changes above to activate container execution.'
                  : (sandboxStatus?.reason || 'Start Docker Desktop or OrbStack to enable container isolation.')}
              </p>
            </div>
            <ToggleSwitch
              checked={sandboxEnabled}
              onChange={() => updateField('sandbox_enabled', sandboxEnabled ? 'false' : 'true')}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div>
              <label className="mb-1 block font-mono text-[10px] text-zinc-500 uppercase">Image</label>
              <Input
                onChange={(e) => updateField('sandbox_image', e.target.value)}
                placeholder="node:22-alpine"
                size="sm"
                value={settings.sandbox_image ?? 'node:22-alpine'}
              />
            </div>
            <div>
              <label className="mb-1 block font-mono text-[10px] text-zinc-500 uppercase">Network</label>
              <Select
                aria-label="Sandbox network mode"
                onChange={(e) => updateField('sandbox_network', e.target.value)}
                size="sm"
                value={settings.sandbox_network ?? 'none'}
              >
                <option value="none">none (air-gapped)</option>
                <option value="bridge">bridge (outbound)</option>
              </Select>
            </div>
            <div>
              <label className="mb-1 block font-mono text-[10px] text-zinc-500 uppercase">Memory</label>
              <Input
                onChange={(e) => updateField('sandbox_memory', e.target.value)}
                placeholder="2g"
                size="sm"
                value={settings.sandbox_memory ?? '2g'}
              />
            </div>
            <div>
              <label className="mb-1 block font-mono text-[10px] text-zinc-500 uppercase">CPUs</label>
              <Input
                onChange={(e) => updateField('sandbox_cpus', e.target.value)}
                placeholder="2"
                size="sm"
                value={settings.sandbox_cpus ?? '2'}
              />
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Ambient Webhooks & GitHub Issue → Factory Trigger */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">
                Ambient Webhooks &amp; GitHub Issue Bridge
              </h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                Automatically provision and start an Autopilot Factory when a labeled GitHub Issue arrives or a CI/Linear webhook fires.
              </p>
            </div>
            <Badge tone={settings.webhook_secret ? 'success' : 'warning'}>
              {settings.webhook_secret ? 'HMAC Protected' : 'Loopback Only'}
            </Badge>
          </div>
        </CardHeader>
        <CardBody className="space-y-4">
          <div className="grid grid-cols-1 gap-2 rounded-xl border border-white/[0.08] bg-[#050609] p-3 font-mono text-[11px] text-zinc-300 sm:grid-cols-2">
            <div>
              <span className="text-zinc-500">GitHub Endpoint: </span>
              <span className="text-emerald-300">POST http://localhost:{appPort}/api/webhooks/github</span>
            </div>
            <div>
              <span className="text-zinc-500">Generic Endpoint: </span>
              <span className="text-sky-300">POST http://localhost:{appPort}/api/webhooks/trigger</span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="block font-mono text-[10px] text-zinc-500 uppercase">
                  HMAC Webhook Secret
                </label>
                <button
                  className="cursor-pointer font-mono text-[10px] text-zinc-400 transition hover:text-zinc-200"
                  onClick={() => setShowWebhookSecret((v) => !v)}
                  type="button"
                >
                  {showWebhookSecret ? 'Hide' : 'Show'}
                </button>
              </div>
              <Input
                onChange={(e) => updateField('webhook_secret', e.target.value)}
                placeholder="whsec_..."
                size="sm"
                type={showWebhookSecret ? 'text' : 'password'}
                value={settings.webhook_secret ?? ''}
              />
              {settings.webhook_secret?.includes('••••') && (
                <p className="mt-1 font-mono text-[10px] text-zinc-500">
                  Stored encrypted — type a new secret to rotate.
                </p>
              )}
            </div>
            <div>
              <label className="mb-1 block font-mono text-[10px] text-zinc-500 uppercase">
                GitHub Trigger Label
              </label>
              <Input
                onChange={(e) => updateField('webhook_github_label', e.target.value)}
                placeholder="agentflow"
                size="sm"
                value={settings.webhook_github_label ?? 'agentflow'}
              />
            </div>
            <div>
              <label className="mb-1 block font-mono text-[10px] text-zinc-500 uppercase">
                Target Repo Dir (optional)
              </label>
              <Input
                onChange={(e) => updateField('webhook_target_dir', e.target.value)}
                placeholder="Leave blank to bootstrap new dir"
                size="sm"
                value={settings.webhook_target_dir ?? ''}
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 border-t border-white/[0.06] pt-3">
            <div>
              <div className="font-mono text-xs font-medium text-zinc-200">
                Auto-Start Provisioned Factories
              </div>
              <p className="text-xs text-zinc-400">
                Immediately enqueue ready tasks in Autopilot mode when a valid webhook fires.
              </p>
            </div>
            <ToggleSwitch
              checked={webhookAutoStart}
              onChange={() => updateField('webhook_auto_start', webhookAutoStart ? 'false' : 'true')}
            />
          </div>

          {deliveries.length > 0 && (
            <div className="space-y-1.5 border-t border-white/[0.06] pt-3">
              <div className="font-mono text-[10px] font-semibold tracking-[0.14em] text-zinc-400 uppercase">
                Recent Webhook Deliveries ({deliveries.length})
              </div>
              <div className="max-h-40 space-y-1.5 overflow-y-auto">
                {deliveries.slice(0, 8).map((d) => (
                  <div
                    key={d.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-[#050609] px-3 py-1.5 font-mono text-[11px]"
                  >
                    <div className="min-w-0 truncate text-zinc-300">
                      <span className="text-zinc-500">[{d.source}:{d.eventType}]</span>{' '}
                      {d.externalRef || d.summary}
                    </div>
                    <Badge
                      size="sm"
                      tone={d.status === 'processed' ? 'success' : d.status === 'failed' ? 'error' : 'neutral'}
                    >
                      {d.status}
                    </Badge>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
