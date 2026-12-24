import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type {
  DurableQueueStatus,
  EvalRunRecord,
  FactoryEvalScorecard,
  GuardrailPolicy,
  LiveBenchmarkScenario,
  PlaybookCategory,
  PlaybookEntry,
  PlaywrightStatus,
  PolicyAction,
  RemoteAuthStatus,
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
const CODEX_AUTH_HELP: Record<NonNullable<SandboxStatus['codexAuth']>, string> = {
  api_key: 'Codex will use the API key from the server environment.',
  login_file: 'Codex will mount your login file read-only. Container processes can read it. Use trusted projects only.',
  disabled: 'Set CODEX_API_KEY or start AgentFlow with AGENTFLOW_DOCKER_CODEX_LOGIN=1 to share a local Codex login with trusted projects.',
  missing_file: 'No usable Codex auth.json found. Run codex login with file storage or set CODEX_API_KEY.',
  unsupported_image: 'Sharing a Codex login requires agentflow-sandbox:3.0. Set CODEX_API_KEY for custom images.',
};
const CLAUDE_AUTH_HELP: Record<NonNullable<SandboxStatus['claudeAuth']>, string> = {
  api_key: 'Claude Code will use the API key from the server environment.',
  oauth_token: 'Claude Code will use the OAuth token from the server environment.',
  keychain: 'Claude Code will request a short-lived access token from macOS Keychain at launch. Container processes can read it. Use trusted projects only.',
  disabled: 'Set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY on the server. For trusted macOS projects, start AgentFlow with AGENTFLOW_DOCKER_CLAUDE_LOGIN=1.',
  unsupported_profile: 'Sharing a Claude Code login requires the default macOS profile. Set CLAUDE_CODE_OAUTH_TOKEN for other profiles or platforms.',
  unsupported_image: 'Sharing a Claude Code login requires agentflow-sandbox:3.0. Set CLAUDE_CODE_OAUTH_TOKEN for custom images.',
};
const PLAYBOOK_CATEGORIES: PlaybookCategory[] = ['lesson', 'style', 'fix', 'architecture', 'security'];

export function AutonomySettingsTab({
  settings,
  updateField,
}: AutonomySettingsTabProps): JSX.Element {
  const [playbooks, setPlaybooks] = useState<PlaybookEntry[]>([]);
  const [policies, setPolicies] = useState<GuardrailPolicy[]>([]);
  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatus | null>(null);
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [queueStatus, setQueueStatus] = useState<DurableQueueStatus | null>(null);
  const [scorecard, setScorecard] = useState<FactoryEvalScorecard | null>(null);
  const [latestEval, setLatestEval] = useState<EvalRunRecord | null>(null);
  const [playwrightStatus, setPlaywrightStatus] = useState<PlaywrightStatus | null>(null);
  const [benchmarks, setBenchmarks] = useState<LiveBenchmarkScenario[]>([]);
  const [selectedBenchId, setSelectedBenchId] = useState('bench-invoice-calc');
  const [benchModel, setBenchModel] = useState('claude:sonnet');
  const [authStatus, setAuthStatus] = useState<RemoteAuthStatus | null>(null);
  const [freshApiToken, setFreshApiToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState<PlaybookCategory>('lesson');
  const [newTrigger, setNewTrigger] = useState('*');
  const [newGuidance, setNewGuidance] = useState('');
  const [addingPb, setAddingPb] = useState(false);
  const [refreshingSandbox, setRefreshingSandbox] = useState(false);
  const [buildingSandbox, setBuildingSandbox] = useState(false);
  const [recoveringQueue, setRecoveringQueue] = useState(false);
  const [runningEval, setRunningEval] = useState(false);
  const [runningBench, setRunningBench] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [showWebhookSecret, setShowWebhookSecret] = useState(false);

  const adaptiveRouting = settings.adaptive_model_routing === 'true';
  const crossProviderFailover = settings.cross_provider_failover !== 'false';
  const durableAutoResume = settings.durable_auto_resume !== 'false';
  const dynamicReplanning = settings.dynamic_replanning !== 'false';
  const autoVerificationGates = settings.auto_verification_gates !== 'false';
  const autoReviewGate = settings.auto_review_gate !== 'false';
  const scopeEnforcement = settings.scope_enforcement ?? 'warn';
  const sandboxEnabled = settings.sandbox_enabled === 'true';
  const agentSandboxEnabled = settings.agent_sandbox_enabled === 'true';
  const webhookAutoStart = settings.webhook_auto_start !== 'false';
  const prAutoPush = settings.pr_auto_push !== 'false';
  const appPort = settings.port ?? '3100';

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [pbs, pols, sbx, whs, dq, ev, pw, bms, auth] = await Promise.all([
        api.fetchPlaybooks(),
        api.fetchGuardrailPolicies(),
        api.fetchSandboxStatus().catch(() => null),
        api.fetchWebhookDeliveries().catch(() => null),
        api.fetchDurableQueueStatus().catch(() => null),
        api.fetchEvalScorecard(30).catch(() => null),
        api.fetchPlaywrightStatus().catch(() => null),
        api.fetchLiveBenchmarks().catch(() => null),
        api.fetchAuthStatus().catch(() => null),
      ]);
      if (!mountedRef.current) return;
      setPlaybooks(pbs);
      setPolicies(pols);
      if (sbx) setSandboxStatus(sbx);
      if (whs) setDeliveries(whs);
      if (dq) setQueueStatus(dq);
      if (pw) setPlaywrightStatus(pw);
      if (bms && bms.length > 0) {
        setBenchmarks(bms);
        setSelectedBenchId((cur) => (bms.some((b) => b.id === cur) ? cur : bms[0]!.id));
      }
      if (auth) setAuthStatus(auth);
      if (ev) {
        setScorecard(ev);
        if (ev.recentEvalRuns?.[0]) {
          setLatestEval(ev.recentEvalRuns[0]);
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load autonomy controls');
    } finally {
      if (mountedRef.current) setLoading(false);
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
      if (mountedRef.current) setSandboxStatus(sbx);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Failed to refresh Docker status');
    } finally {
      if (mountedRef.current) setRefreshingSandbox(false);
    }
  };

  const handleBuildSandboxImage = async () => {
    setBuildingSandbox(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.buildSandboxImage(settings.agent_sandbox_image?.trim() || undefined);
      if (!mountedRef.current) return;
      if (res.ok) {
        setNotice(`Built Agent Sandbox image "${res.image}" in ${(res.durationMs / 1000).toFixed(1)}s.`);
        const sbx = await api.fetchSandboxStatus(true).catch(() => null);
        if (mountedRef.current && sbx) setSandboxStatus(sbx);
      } else {
        setError(`Sandbox image build failed: ${res.output.slice(-240)}`);
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Sandbox image build failed');
    } finally {
      if (mountedRef.current) setBuildingSandbox(false);
    }
  };

  const handleRunLiveBenchmark = async () => {
    const models = benchModel
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
    if (!selectedBenchId || models.length === 0) return;
    setRunningBench(true);
    setError(null);
    setNotice(null);
    try {
      const run = await api.runLiveBenchmark({ scenarioId: selectedBenchId, models });
      if (!mountedRef.current) return;
      setLatestEval(run);
      const ev = await api.fetchEvalScorecard(30).catch(() => null);
      if (mountedRef.current && ev) setScorecard(ev);
      setNotice(`Live Benchmark "${run.suiteName}" finished: ${run.passedCases}/${run.totalCases} passed (${run.passAt1}% pass@1).`);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Live benchmark failed');
    } finally {
      if (mountedRef.current) setRunningBench(false);
    }
  };

  const handleRotateApiToken = async () => {
    setRotatingToken(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.rotateRemoteApiToken();
      if (!mountedRef.current) return;
      setFreshApiToken(res.token);
      setNotice(res.message);
      const auth = await api.fetchAuthStatus().catch(() => null);
      if (mountedRef.current && auth) setAuthStatus(auth);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Failed to rotate API token');
    } finally {
      if (mountedRef.current) setRotatingToken(false);
    }
  };

  const handleDisableRemoteAuth = async () => {
    setError(null);
    setNotice(null);
    try {
      await api.disableRemoteAuth();
      if (!mountedRef.current) return;
      setFreshApiToken(null);
      setNotice('Remote API token authentication disabled (loopback-only default restored).');
      const auth = await api.fetchAuthStatus().catch(() => null);
      if (mountedRef.current && auth) setAuthStatus(auth);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Failed to disable remote auth');
    }
  };

  const handleRecoverQueue = async () => {
    setRecoveringQueue(true);
    setError(null);
    setNotice(null);
    try {
      const rep = await api.recoverDurableQueueNow({ autoResume: durableAutoResume });
      if (!mountedRef.current) return;
      setNotice(
        `Durable Queue scan: recovered ${rep.recoveredTasks} task(s), ${rep.expiredLeases} expired lease(s), resumed ${rep.resumedTaskIds.length} task(s).`,
      );
      const dq = await api.fetchDurableQueueStatus().catch(() => null);
      if (mountedRef.current && dq) setQueueStatus(dq);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Queue recovery failed');
    } finally {
      if (mountedRef.current) setRecoveringQueue(false);
    }
  };

  const handleRunEvalSuite = async () => {
    setRunningEval(true);
    setError(null);
    setNotice(null);
    try {
      const run = await api.runFactoryEvalSuite('autonomy-v30-core');
      if (!mountedRef.current) return;
      setLatestEval(run);
      const ev = await api.fetchEvalScorecard(30).catch(() => null);
      if (mountedRef.current && ev) setScorecard(ev);
      setNotice(`Eval Suite "${run.suiteName}" finished: ${run.passedCases}/${run.totalCases} passed (${run.passAt1}% pass@1).`);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Eval harness failed');
    } finally {
      if (mountedRef.current) setRunningEval(false);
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
      {notice && (
        <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {/* AgentFlow 3.0: Durable Execution Queue, Scope Enforcement & Dynamic Re-Planning */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">Autonomous Engine 3.0 Controls</h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                Crash-resilient SQLite Durable Execution Queue, Wave-End Dynamic Re-Planning, and Hard Scope Enforcement.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Badge tone={(queueStatus?.staleLeaseCount ?? 0) > 0 ? 'warning' : 'success'}>
                {queueStatus
                  ? `${queueStatus.counts.leased} active · ${queueStatus.counts.pending} pending`
                  : 'Queue Ready'}
              </Badge>
              <Button
                disabled={recoveringQueue}
                onClick={() => void handleRecoverQueue()}
                size="sm"
                variant="ghost"
              >
                {recoveringQueue ? 'Scanning...' : 'Recover Queue'}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardBody className="space-y-3.5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="font-mono text-xs font-medium text-zinc-200">
                Durable Auto-Resume on Crash / Restart
              </div>
              <p className="text-xs text-zinc-400">
                Reclaims expired worker leases and resumes interrupted tasks on their existing git worktree and CLI session.
              </p>
            </div>
            <ToggleSwitch
              checked={durableAutoResume}
              onChange={() => updateField('durable_auto_resume', durableAutoResume ? 'false' : 'true')}
            />
          </div>

          <div className="flex items-center justify-between gap-4 border-t border-white/[0.06] pt-3">
            <div>
              <div className="font-mono text-xs font-medium text-zinc-200">
                Wave-End Dynamic Re-Planning
              </div>
              <p className="text-xs text-zinc-400">
                After each wave merges, inspects the live Repo-Map &amp; git diff to enrich, split, or re-serialize remaining queued tasks.
              </p>
            </div>
            <ToggleSwitch
              checked={dynamicReplanning}
              onChange={() => updateField('dynamic_replanning', dynamicReplanning ? 'false' : 'true')}
            />
          </div>

          <div className="flex items-center justify-between gap-4 border-t border-white/[0.06] pt-3">
            <div>
              <div className="font-mono text-xs font-medium text-zinc-200">
                Default Verification Gates
              </div>
              <p className="text-xs text-zinc-400">
                Adds the typecheck, lint, test and build scripts in package.json as required gates on new pipelines.
              </p>
            </div>
            <ToggleSwitch
              checked={autoVerificationGates}
              onChange={() => updateField('auto_verification_gates', autoVerificationGates ? 'false' : 'true')}
            />
          </div>

          <div className="flex items-center justify-between gap-4 border-t border-white/[0.06] pt-3">
            <div>
              <div className="font-mono text-xs font-medium text-zinc-200">
                AI Review Gate
              </div>
              <p className="text-xs text-zinc-400">
                On new autopilot and gates-only pipelines, a model other than the author must approve each task. Requires Default Verification Gates. Each review uses tokens.
              </p>
            </div>
            <ToggleSwitch
              checked={autoReviewGate}
              onChange={() => updateField('auto_review_gate', autoReviewGate ? 'false' : 'true')}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.06] pt-3">
            <div>
              <div className="font-mono text-xs font-medium text-zinc-200">
                File Ownership Scope Enforcement
              </div>
              <p className="text-xs text-zinc-400">
                Audits git diffs after each agent run against declared ownedPaths. Strict blocks out-of-scope edits before merge.
              </p>
            </div>
            <div className="w-44">
              <Select
                aria-label="Scope enforcement mode"
                onChange={(e) => updateField('scope_enforcement', e.target.value)}
                size="sm"
                value={scopeEnforcement}
              >
                <option value="off">off</option>
                <option value="warn">warn (log + blackboard)</option>
                <option value="strict">strict (block task)</option>
              </Select>
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Adaptive Model Router & Cross-Provider Failover */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">Adaptive Model Routing &amp; Failover</h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                Routes by task complexity, budget pressure, and empirical pass@1 telemetry; automatically fails over across providers on rate-limit or auth expiry.
              </p>
            </div>
            <Badge tone={adaptiveRouting || crossProviderFailover ? 'success' : 'neutral'}>
              {adaptiveRouting ? 'Adaptive + Failover' : crossProviderFailover ? 'Failover On' : 'Off'}
            </Badge>
          </div>
        </CardHeader>
        <CardBody className="space-y-3.5">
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
          <div className="flex items-center justify-between gap-4 border-t border-white/[0.06] pt-3">
            <div className="space-y-1">
              <div className="font-mono text-xs font-medium text-zinc-200">
                Cross-Provider Auto-Failover
              </div>
              <p className="text-xs text-zinc-400">
                Switches to an equivalent-tier model on another healthy provider when a CLI hits rate limits, auth expiration, or terminal errors.
              </p>
            </div>
            <ToggleSwitch
              checked={crossProviderFailover}
              onChange={() => updateField('cross_provider_failover', crossProviderFailover ? 'false' : 'true')}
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
                Runs verification commands in disposable containers with CPU, memory and network limits. Verification stops if Docker is unavailable.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={sandboxStatus?.available ? 'success' : 'neutral'}>
                {sandboxStatus?.available
                  ? `Docker ${sandboxStatus.dockerVersion ?? 'ready'}`
                  : 'Docker Unavailable'}
              </Badge>
              {sandboxStatus?.available && (
                <Badge tone={sandboxStatus.agentImageReady ? 'success' : 'warning'}>
                  {sandboxStatus.agentImageReady ? 'Agent Image Ready' : 'Image Not Built'}
                </Badge>
              )}
              {sandboxStatus?.available && sandboxStatus.dockerfilePresent && (
                <Button
                  disabled={buildingSandbox}
                  onClick={() => void handleBuildSandboxImage()}
                  size="sm"
                  variant="primary"
                >
                  {buildingSandbox ? 'Building Image...' : 'Build Sandbox Image'}
                </Button>
              )}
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
                Enable Gate Verification Container Sandbox
              </div>
              <p className="text-xs text-zinc-400">
                {sandboxStatus?.available
                  ? 'Runs command gates in containers. If Docker is unavailable, verification fails.'
                  : (sandboxStatus?.reason || 'Start Docker Desktop or OrbStack to enable container isolation.')}
              </p>
            </div>
            <ToggleSwitch
              checked={sandboxEnabled}
              onChange={() => updateField('sandbox_enabled', sandboxEnabled ? 'false' : 'true')}
            />
          </div>

          <div className="flex items-center justify-between gap-4 border-t border-white/[0.06] pt-3">
            <div>
              <div className="font-mono text-xs font-medium text-zinc-200">
                Enable Agent-Level Container Sandbox (3.0)
              </div>
              <p className="text-xs text-zinc-400">
                Runs coding agents in disposable containers. Tasks stop if Docker or the configured image is unavailable.
              </p>
            </div>
            <ToggleSwitch
              checked={agentSandboxEnabled}
              onChange={() => updateField('agent_sandbox_enabled', agentSandboxEnabled ? 'false' : 'true')}
            />
          </div>
          {agentSandboxEnabled && sandboxStatus && (
            <div className="space-y-1 text-xs text-zinc-400">
              {sandboxStatus.codexAuth && <p>{CODEX_AUTH_HELP[sandboxStatus.codexAuth]}</p>}
              {sandboxStatus.claudeAuth && <p>{CLAUDE_AUTH_HELP[sandboxStatus.claudeAuth]}</p>}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-5">
            <div>
              <label className="mb-1 block font-mono text-[10px] text-zinc-500 uppercase">Gate Image</label>
              <Input
                onChange={(e) => updateField('sandbox_image', e.target.value)}
                placeholder="node:22-alpine"
                size="sm"
                value={settings.sandbox_image ?? 'node:22-alpine'}
              />
            </div>
            <div>
              <label className="mb-1 block font-mono text-[10px] text-zinc-500 uppercase">Agent CLI Image</label>
              <Input
                onChange={(e) => updateField('agent_sandbox_image', e.target.value)}
                placeholder="agentflow-sandbox:3.0"
                size="sm"
                value={settings.agent_sandbox_image ?? 'agentflow-sandbox:3.0'}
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

          {playwrightStatus && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-[#050609] px-3.5 py-2.5 text-xs">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[11px] font-medium text-zinc-200">
                    Interactive E2E Browser QA (Playwright)
                  </span>
                  <Badge size="sm" tone={playwrightStatus.installed ? 'success' : 'warning'}>
                    {playwrightStatus.installed ? 'Playwright Ready' : 'HTTP Fallback'}
                  </Badge>
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  {playwrightStatus.note}
                  {!playwrightStatus.installed && (
                    <span className="ml-1.5 font-mono text-sky-300">{playwrightStatus.installCommand}</span>
                  )}
                </p>
              </div>
            </div>
          )}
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
              {/••••|\.\.\./.test(settings.webhook_secret ?? '') && (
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

          <div className="flex items-center justify-between gap-4 border-t border-white/[0.06] pt-3">
            <div>
              <div className="font-mono text-xs font-medium text-zinc-200">
                Auto-Push PR Review &amp; CI Fixes
              </div>
              <p className="text-xs text-zinc-400">
                Automatically merges completed PR Review / CI Failure fixer commits into the PR branch and pushes to origin.
              </p>
            </div>
            <ToggleSwitch
              checked={prAutoPush}
              onChange={() => updateField('pr_auto_push', prAutoPush ? 'false' : 'true')}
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
      {/* Factory Eval Harness & Live Model Scorecard (3.0) */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">Factory Eval Harness &amp; Model Scorecard</h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                Benchmarks autonomy guardrails, scope containment, semantic retrieval, router failover, and tracks empirical pass@1 across models.
              </p>
            </div>
            <Button
              disabled={runningEval}
              onClick={() => void handleRunEvalSuite()}
              size="sm"
              variant="primary"
            >
              {runningEval ? 'Running Suite...' : 'Run Core Eval Suite'}
            </Button>
          </div>
        </CardHeader>
        <CardBody className="space-y-3">
          {scorecard && (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-lg border border-white/[0.07] bg-[#050609] p-2.5">
                <div className="font-mono text-[9.5px] text-zinc-500 uppercase">Global Pass@1</div>
                <div className="mt-1 font-mono text-sm font-semibold text-emerald-300">
                  {scorecard.summary.globalPassAt1}%
                </div>
              </div>
              <div className="rounded-lg border border-white/[0.07] bg-[#050609] p-2.5">
                <div className="font-mono text-[9.5px] text-zinc-500 uppercase">Self-Heal Recovery</div>
                <div className="mt-1 font-mono text-sm font-semibold text-sky-300">
                  {scorecard.summary.selfHealRecoveryRate}%
                </div>
              </div>
              <div className="rounded-lg border border-white/[0.07] bg-[#050609] p-2.5">
                <div className="font-mono text-[9.5px] text-zinc-500 uppercase">Auto-Failovers</div>
                <div className="mt-1 font-mono text-sm font-semibold text-amber-300">
                  {scorecard.summary.totalFailovers}
                </div>
              </div>
              <div className="rounded-lg border border-white/[0.07] bg-[#050609] p-2.5">
                <div className="font-mono text-[9.5px] text-zinc-500 uppercase">Dynamic Replans</div>
                <div className="mt-1 font-mono text-sm font-semibold text-violet-300">
                  {scorecard.summary.totalReplans}
                </div>
              </div>
            </div>
          )}

          {scorecard && scorecard.models.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-white/[0.07] bg-[#050609] p-3">
              <div className="font-mono text-[10px] font-semibold tracking-[0.14em] text-zinc-400 uppercase">
                Empirical Model Performance (Last {scorecard.windowDays}d)
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left font-mono text-[10.5px]">
                  <thead>
                    <tr className="border-b border-white/[0.07] text-zinc-500">
                      <th className="py-1.5 pr-3">Model</th>
                      <th className="py-1.5 pr-3">Runs</th>
                      <th className="py-1.5 pr-3">Pass@1</th>
                      <th className="py-1.5 pr-3">Overall</th>
                      <th className="py-1.5 pr-3">Avg Latency</th>
                      <th className="py-1.5 pr-3">Avg Cost</th>
                      <th className="py-1.5">State</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scorecard.models.slice(0, 8).map((m) => (
                      <tr key={m.model} className="border-b border-white/[0.04] text-zinc-300">
                        <td className="py-1.5 pr-3 font-medium text-white">{m.model}</td>
                        <td className="py-1.5 pr-3 tabular-nums">{m.totalRuns}</td>
                        <td className="py-1.5 pr-3 text-emerald-300 tabular-nums">{m.passAt1Rate}%</td>
                        <td className="py-1.5 pr-3 text-sky-300 tabular-nums">{m.overallPassRate}%</td>
                        <td className="py-1.5 pr-3 text-zinc-400 tabular-nums">
                          {(m.avgDurationMs / 1000).toFixed(1)}s
                        </td>
                        <td className="py-1.5 pr-3 text-zinc-400 tabular-nums">${m.avgCostUsd.toFixed(4)}</td>
                        <td className="py-1.5">
                          <Badge size="sm" tone={m.inCooldown ? 'warning' : 'success'}>
                            {m.inCooldown ? 'Cooldown' : 'Healthy'}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {scorecard && (scorecard.blueprints?.length ?? 0) > 0 && (
            <div className="space-y-1.5 rounded-xl border border-white/[0.07] bg-[#050609] p-3">
              <div className="font-mono text-[10px] font-semibold tracking-[0.14em] text-zinc-400 uppercase">
                Blueprint Factory KPIs
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {scorecard.blueprints!.slice(0, 6).map((bp) => (
                  <div
                    key={bp.blueprintId}
                    className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.05] bg-[#08090e] px-2.5 py-1.5 font-mono text-[10px]"
                  >
                    <span className="truncate font-medium text-zinc-200">{bp.blueprintId}</span>
                    <span className="shrink-0 text-zinc-400 tabular-nums">
                      {bp.completedFactories}/{bp.factoryCount} done · {bp.completedTasks}/{bp.totalTasks} tasks · ${bp.avgCostUsd.toFixed(2)} avg
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {latestEval && (
            <div className="space-y-1.5 rounded-xl border border-white/[0.07] bg-[#050609] p-3">
              <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                <span className="font-semibold text-white">
                  Latest Eval: {latestEval.suiteName} ({latestEval.passedCases}/{latestEval.totalCases})
                </span>
                <Badge size="sm" tone={latestEval.passAt1 === 100 ? 'success' : 'warning'}>
                  {latestEval.passAt1}% pass@1
                </Badge>
              </div>
              <div className="grid grid-cols-1 gap-1 pt-1 sm:grid-cols-2">
                {latestEval.cases.map((c) => (
                  <div
                    key={c.id}
                    className="flex items-center justify-between gap-2 rounded-md border border-white/[0.05] bg-[#08090e] px-2.5 py-1 font-mono text-[10px]"
                  >
                    <span className="truncate text-zinc-300">{c.name}</span>
                    <span className={c.passed ? 'shrink-0 text-emerald-400' : 'shrink-0 text-rose-400'}>
                      {c.passed ? 'PASS' : 'FAIL'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {benchmarks.length > 0 && (
            <div className="space-y-2.5 rounded-xl border border-white/[0.07] bg-[#050609] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-mono text-[10px] font-semibold tracking-[0.14em] text-amber-300 uppercase">
                    Live End-to-End LLM Benchmark Runner
                  </div>
                  <p className="mt-0.5 text-[11px] text-zinc-400">
                    Runs real coding CLIs inside disposable git repos against unit tests and records empirical pass@1 &amp; latency.
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <Select
                  aria-label="Live benchmark scenario"
                  onChange={(e) => setSelectedBenchId(e.target.value)}
                  size="sm"
                  value={selectedBenchId}
                >
                  {benchmarks.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.category})
                    </option>
                  ))}
                </Select>
                <Input
                  aria-label="Models to benchmark"
                  onChange={(e) => setBenchModel(e.target.value)}
                  placeholder="claude:sonnet, codex:gpt-6.2-sol"
                  size="sm"
                  value={benchModel}
                />
                <Button
                  disabled={runningBench || !benchModel.trim()}
                  onClick={() => void handleRunLiveBenchmark()}
                  size="sm"
                  variant="secondary"
                >
                  {runningBench ? 'Running Live CLI...' : 'Run Live Benchmark'}
                </Button>
              </div>
            </div>
          )}
        </CardBody>
      </Card>

      {/* Remote Server Access & API Token Authentication */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-white">Remote Server Access &amp; API Token Auth</h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                Protects all REST, SSE, and MCP endpoints with constant-time Bearer / HttpOnly cookie authentication when hosting on a VPS or LAN (<code className="font-mono text-zinc-200">AGENTFLOW_HOST=0.0.0.0</code>).
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Badge tone={authStatus?.remoteAuthEnabled ? 'success' : 'neutral'}>
                {authStatus?.remoteAuthEnabled
                  ? authStatus.envTokenActive ? 'Env Token Active' : 'Token Auth Active'
                  : `Localhost Only (${authStatus?.bindHost ?? '127.0.0.1'})`}
              </Badge>
            </div>
          </div>
        </CardHeader>
        <CardBody className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-mono text-[10px] text-zinc-500 uppercase">
                Allowed Remote CORS Origins (comma-separated)
              </label>
              <Input
                onChange={(e) => updateField('remote_allowed_origins', e.target.value)}
                placeholder="https://factory.example.com"
                size="sm"
                value={settings.remote_allowed_origins ?? ''}
              />
            </div>
            <div className="flex flex-col items-end justify-end gap-1.5">
              <div className="flex items-center gap-2">
                <Button
                  disabled={rotatingToken || Boolean(authStatus?.envTokenActive)}
                  onClick={() => void handleRotateApiToken()}
                  size="sm"
                  variant="primary"
                >
                  {rotatingToken ? 'Generating...' : authStatus?.hasStoredToken ? 'Rotate API Token' : 'Generate & Enable Token Auth'}
                </Button>
                {authStatus?.remoteAuthEnabled
                  && !authStatus.envTokenActive
                  && ['127.0.0.1', 'localhost', '::1'].includes(authStatus.bindHost) && (
                    <Button
                      onClick={() => void handleDisableRemoteAuth()}
                      size="sm"
                      variant="ghost"
                    >
                      Disable Auth
                    </Button>
                )}
              </div>
              {authStatus?.envTokenActive && (
                <span className="font-mono text-[10px] text-amber-300/90">
                  Token controlled by AGENTFLOW_API_TOKEN env var
                </span>
              )}
              {authStatus?.remoteAuthEnabled
                && !authStatus.envTokenActive
                && !['127.0.0.1', 'localhost', '::1'].includes(authStatus.bindHost) && (
                  <span className="font-mono text-[10px] text-zinc-400">
                    Auth locked while bound to {authStatus.bindHost}
                  </span>
              )}
            </div>
          </div>

          {freshApiToken && (
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 font-mono text-xs text-emerald-200">
              <div className="text-[10px] font-semibold tracking-wider text-emerald-400 uppercase">
                New API Token (Shown Once — Copy Now)
              </div>
              <div className="mt-1 break-all select-all text-white">{freshApiToken}</div>
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
