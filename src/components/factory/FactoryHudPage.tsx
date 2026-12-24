import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  AutonomyMode,
  BlackboardEntry,
  DependencyCondition,
  GateType,
  LogEntry,
  Pipeline,
  PipelineContract,
  DeliveryFollowUp,
  DeliveryWatch,
  PreviewSession,
  ReplanHistoryEntry,
  RepoMapSummary,
  Task,
  VerificationGate,
} from '@/types';
import * as api from '@/lib/api';
import { useAgents } from '@/context/AgentContext';
import { usePipelines } from '@/context/PipelineContext';
import { useTelemetry } from '@/context/TelemetryContext';
import { ConfirmDialog } from '@/components/atoms/ConfirmDialog';
import { Modal, Select } from '@/components/ui';
import { cn } from '@/lib/utils';
import { DeployPanel } from './DeployPanel';
import { TopologyCanvas } from './TopologyCanvas';
import { ReactorCanvas } from './ReactorCanvas';
import { DormantReactor } from './DormantReactor';
import { CardEdgeRail, StreamKineticGlyph } from './StreamKineticGlyph';
import { FactoryLauncherModal } from './FactoryLauncherModal';

const AddTaskDrawer = lazy(async () => {
  const m = await import('@/components/pipelines/AddTaskDrawer');
  return { default: m.AddTaskDrawer };
});

const TaskDrawer = lazy(async () => {
  const m = await import('@/components/pipelines/TaskDrawer');
  return { default: m.TaskDrawer };
});

const PipelineSettingsDrawer = lazy(async () => {
  const m = await import('@/components/pipelines/PipelineSettingsDrawer');
  return { default: m.PipelineSettingsDrawer };
});

const RoutinesDrawer = lazy(async () => {
  const m = await import('@/components/pipelines/RoutinesDrawer');
  return { default: m.RoutinesDrawer };
});

const LogPanel = lazy(async () => {
  const m = await import('@/components/pipelines/LogPanel');
  return { default: m.LogPanel };
});

const PipelineIntegrationPanel = lazy(async () => {
  const m = await import('@/components/pipelines/PipelineIntegrationPanel');
  return { default: m.PipelineIntegrationPanel };
});

type HudMode = 'reactor' | 'spec_gates' | 'delivery' | 'observatory';

interface FactoryHudPageProps {
  launcherOpen: boolean;
  launcherBlueprintId?: string;
  onOpenLauncher: (blueprintId?: string) => void;
  onCloseLauncher: () => void;
}

const AUTONOMY_ORDER: AutonomyMode[] = ['autopilot', 'gates_only', 'supervised'];

export function FactoryHudPage({
  launcherOpen,
  launcherBlueprintId,
  onOpenLauncher,
  onCloseLauncher,
}: FactoryHudPageProps) {
  const {
    pipelines,
    refresh,
    approveTask,
    rejectTask,
    addTask,
    batchAddTasks,
    abortTask,
    startTask,
    moveTask,
    retryTask,
    deleteTask,
    runPipeline,
    pausePipeline,
    removePipeline,
    archiveTask,
    actionError,
    clearActionError,
  } = usePipelines();
  const { agents } = useAgents();
  const { connected, events, attention, attentionCount, refreshAttention } = useTelemetry();

  const [selectedPipelineId, setSelectedPipelineId] = useState(() =>
    localStorage.getItem('agentflow_selected_pipeline') ?? '',
  );
  const [hudMode, setHudMode] = useState<HudMode>('reactor');
  const [reactorLayout, setReactorLayout] = useState<'reactor' | 'dag'>('reactor');
  const [includePrVideo, setIncludePrVideo] = useState(false);
  const [prFollowUp, setPrFollowUp] = useState<DeliveryFollowUp>('none');
  const [delivery, setDelivery] = useState<DeliveryWatch | null>(null);
  const [deliveryTab, setDeliveryTab] = useState<'preview' | 'git'>('preview');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [showAddTask, setShowAddTask] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showRoutines, setShowRoutines] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [showAttentionPop, setShowAttentionPop] = useState(false);
  const [showFactoryMenu, setShowFactoryMenu] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);

  // Live 2.0 factory state for active pipeline
  const [contract, setContract] = useState<PipelineContract | null>(null);
  const [specDraft, setSpecDraft] = useState('');
  const [specDirty, setSpecDirty] = useState(false);
  const specDirtyRef = useRef(false);
  specDirtyRef.current = specDirty;
  const [gates, setGates] = useState<VerificationGate[]>([]);
  const [blackboard, setBlackboard] = useState<BlackboardEntry[]>([]);
  const [preview, setPreview] = useState<PreviewSession | null>(null);
  const [repoMap, setRepoMap] = useState<RepoMapSummary | null>(null);
  const [replanHistory, setReplanHistory] = useState<ReplanHistoryEntry[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);

  // Inline forms & feedback
  const [directiveText, setDirectiveText] = useState('');
  const [sendingDirective, setSendingDirective] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [newGateName, setNewGateName] = useState('');
  const [newGateType, setNewGateType] = useState<GateType>('command');
  const [newGateCmd, setNewGateCmd] = useState('');
  const [previewCmd, setPreviewCmd] = useState('');
  const [busyActions, setBusyActions] = useState<Set<string>>(() => new Set());

  const isBusy = useCallback((key: string) => busyActions.has(key), [busyActions]);
  const withBusy = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusyActions((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    try {
      await fn();
    } finally {
      setBusyActions((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }, []);

  const pipeline = useMemo<Pipeline | undefined>(
    () => pipelines.find((p) => p.id === selectedPipelineId) ?? pipelines[0],
    [pipelines, selectedPipelineId],
  );
  const activePipelineIdRef = useRef<string | undefined>(pipeline?.id);
  activePipelineIdRef.current = pipeline?.id;

  const selectedTask = useMemo<Task | null>(
    () => pipeline?.tasks.find((t) => t.id === selectedTaskId) ?? null,
    [pipeline, selectedTaskId],
  );

  const flashToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 5000);
  }, []);

  useEffect(() => {
    if (pipeline?.id && pipeline.id !== selectedPipelineId) {
      setSelectedPipelineId(pipeline.id);
    }
  }, [pipeline?.id, selectedPipelineId]);

  useEffect(() => {
    if (selectedPipelineId) {
      localStorage.setItem('agentflow_selected_pipeline', selectedPipelineId);
    }
  }, [selectedPipelineId]);

  // Load 2.0 contract, gates, blackboard, preview for active pipeline (guarded against cross-factory races)
  const metaRequestIdRef = useRef(0);
  const lastMetaPipelineRef = useRef<string | null>(null);

  const loadFactoryMeta = useCallback(
    async (pid: string, options?: { forceSpecReset?: boolean; includeRepoMap?: boolean }) => {
      const reqId = ++metaRequestIdRef.current;
      const includeRepoMap = options?.includeRepoMap ?? false;
      const [ctr, gt, bb, pv, rm, rph] = await Promise.allSettled([
        api.fetchFactoryContract(pid),
        api.fetchPipelineGates(pid),
        api.fetchBlackboard(pid),
        api.fetchPreviewStatus(pid),
        includeRepoMap ? api.fetchFactoryRepoMap(pid) : Promise.resolve(null),
        includeRepoMap ? api.fetchFactoryReplanHistory(pid) : Promise.resolve(null),
      ]);
      if (reqId !== metaRequestIdRef.current || activePipelineIdRef.current !== pid) return;

      if (ctr.status === 'fulfilled') {
        setContract(ctr.value);
        if (options?.forceSpecReset || !specDirtyRef.current) {
          setSpecDraft(ctr.value?.specMarkdown ?? '');
          setSpecDirty(false);
        }
      }
      if (gt.status === 'fulfilled') setGates(gt.value);
      if (bb.status === 'fulfilled') setBlackboard(bb.value);
      if (pv.status === 'fulfilled') setPreview(pv.value);
      if (includeRepoMap && rm.status === 'fulfilled' && rm.value) setRepoMap(rm.value);
      if (includeRepoMap && rph.status === 'fulfilled' && rph.value) setReplanHistory(rph.value);
    },
    [],
  );

  useEffect(() => {
    if (!pipeline?.id) return;
    const switchedPipeline = lastMetaPipelineRef.current !== pipeline.id;
    lastMetaPipelineRef.current = pipeline.id;
    if (switchedPipeline) {
      setContract(null);
      setSpecDraft('');
      setSpecDirty(false);
      setGates([]);
      setBlackboard([]);
      setPreview(null);
      setRepoMap(null);
      setReplanHistory([]);
    }
    void loadFactoryMeta(pipeline.id, {
      forceSpecReset: switchedPipeline,
      includeRepoMap: hudMode === 'spec_gates',
    });
  }, [pipeline?.id, hudMode, loadFactoryMeta]);

  useEffect(() => {
    if (!showLogs || !pipeline?.id) {
      setLogs([]);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const data = await api.fetchLogs(pipeline.id);
        if (!cancelled) setLogs(data);
      } catch { /* ignore */ }
    };
    void load();
    const timer = setInterval(() => void load(), 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [showLogs, pipeline?.id]);

  const pipelineId = pipeline?.id;
  useEffect(() => {
    setDelivery(null);
    setPrFollowUp('none');
    if (hudMode !== 'delivery' || !pipelineId) return;
    let cancelled = false;
    const load = async () => {
      try {
        const data = await api.fetchDelivery(pipelineId);
        if (!cancelled) setDelivery(data);
      } catch { /* keep the last known state */ }
    };
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [hudMode, pipelineId]);
  const openDelivery = delivery && delivery.state !== 'merged' && delivery.state !== 'closed' ? delivery : null;

  // ─── Actions ───

  const handleCycleAutonomy = async () => {
    if (!pipeline) return;
    const cur = pipeline.autonomyMode ?? 'supervised';
    const next = AUTONOMY_ORDER[(AUTONOMY_ORDER.indexOf(cur) + 1) % AUTONOMY_ORDER.length]!;
    try {
      await api.updatePipeline(pipeline.id, { autonomyMode: next });
      await refresh();
      flashToast(`Autonomy mode switched to ${next.replace('_', ' ')}`);
    } catch (err) {
      flashToast(err instanceof Error ? err.message : 'Failed to switch autonomy mode');
    }
  };

  const handleSendDirective = async () => {
    if (!pipeline || !directiveText.trim()) return;
    const targetPid = pipeline.id;
    setSendingDirective(true);
    try {
      const res = await api.sendDirectorDirective(targetPid, directiveText.trim(), true);
      if (activePipelineIdRef.current !== targetPid) return;
      setDirectiveText('');
      flashToast(`Director: ${res.summary}`);
      await refresh();
      await loadFactoryMeta(targetPid, { includeRepoMap: hudMode === 'spec_gates' });
    } catch (err) {
      flashToast(err instanceof Error ? err.message : 'Directive failed');
    } finally {
      setSendingDirective(false);
    }
  };

  const handleMergeTrain = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('merge', async () => {
      try {
        const res = await api.runFactoryMergeTrain(targetPid);
        if (res.conflictTaskId) {
          flashToast(`Merge conflict detected — spawned fixer ${res.fixerTaskId}`);
        } else {
          flashToast(`Merged ${res.mergedTaskIds.length} branch(es) into ${res.integrationBranch}`);
        }
        await refresh();
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'Merge train failed');
      }
    });
  };

  const handleDeliverPr = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('pr', async () => {
      try {
        const res = await api.deliverFactoryPr(targetPid, {
          includeVideo: includePrVideo,
          followUp: openDelivery?.followUp ?? prFollowUp,
        });
        if (activePipelineIdRef.current === targetPid) setDelivery(res.delivery);
        const video = !res.video
          ? ''
          : res.video.error
            ? ` ${res.video.error}`
            : res.video.checksPassed ? ' Video added.' : ' Video added. Browser checks failed during the recording.';
        flashToast(`${res.created ? 'PR created' : 'PR updated'}: ${res.prUrl}${video && '.'}${video}`);
        setIncludePrVideo(false);
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'PR delivery failed');
      }
    });
  };

  const handleFollowUpChange = async (followUp: DeliveryFollowUp) => {
    if (!pipeline || !openDelivery) {
      setPrFollowUp(followUp);
      return;
    }
    const targetPid = pipeline.id;
    await withBusy('pr_follow_up', async () => {
      try {
        const res = await api.setDeliveryFollowUp(targetPid, followUp);
        if (activePipelineIdRef.current === targetPid) setDelivery(res);
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'Could not change what happens after the PR opens');
      }
    });
  };

  const handleSyncPrFeedback = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('pr_sync', async () => {
      try {
        const res = await api.syncFactoryPrFeedback(targetPid, false);
        flashToast(res.summary);
        if (res.fixerTaskId) {
          await refresh();
        }
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'PR feedback sync failed');
      }
    });
  };

  const handleProvisionGitHubRepo = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('gh_repo', async () => {
      try {
        const res = await api.provisionFactoryGitHubRepo(targetPid, {
          visibility: 'private',
          ensureCi: true,
          pushInitial: true,
        });
        flashToast(res.summary);
        await refresh();
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'GitHub repo provisioning failed');
      }
    });
  };

  const handleRefreshRepoMap = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('repo_map', async () => {
      try {
        const res = await api.fetchFactoryRepoMap(targetPid, { refresh: true, write: true });
        if (activePipelineIdRef.current !== targetPid) return;
        setRepoMap(res);
        flashToast(`Repo-Map indexed ${res.fileCount} files (${res.symbolCount} exports, ${res.routeCount} routes)`);
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'Repo-Map refresh failed');
      }
    });
  };

  const handleTriggerReplan = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('replan', async () => {
      try {
        const res = await api.triggerFactoryReplan(targetPid, { force: true });
        if (activePipelineIdRef.current !== targetPid) return;
        await Promise.all([refresh(), loadFactoryMeta(targetPid, { includeRepoMap: true })]);
        flashToast(res.summary);
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'Dynamic replan failed');
      }
    });
  };

  const handleSaveSpecDraft = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('save_spec', async () => {
      try {
        const saved = await api.saveFactoryContract(targetPid, {
          specMarkdown: specDraft,
        });
        if (activePipelineIdRef.current !== targetPid) return;
        setContract(saved);
        setSpecDirty(false);
        flashToast(`SPEC v${saved.version} draft saved`);
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'Failed to save SPEC draft');
      }
    });
  };

  const handleFreezeSpec = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('freeze', async () => {
      try {
        const frozen = await api.freezeFactoryContract(targetPid, {
          specMarkdown: specDraft,
        });
        if (activePipelineIdRef.current !== targetPid) return;
        setContract(frozen);
        setSpecDirty(false);
        flashToast(`SPEC v${frozen.version} frozen & published to blackboard`);
        await loadFactoryMeta(targetPid, { forceSpecReset: true, includeRepoMap: true });
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'Spec freeze failed');
      }
    });
  };

  const handleGenerateAiPlan = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('ai_plan', async () => {
      try {
        const allQueued = pipeline.tasks.every((t) => t.status === 'queued');
        const res = await api.generateAutonomousFactoryPlan(targetPid, {
          replaceExistingTasks: allQueued,
        });
        if (activePipelineIdRef.current !== targetPid) return;
        setContract(res.contract);
        setSpecDraft(res.contract.specMarkdown);
        setSpecDirty(false);
        await Promise.all([refresh(), loadFactoryMeta(targetPid, { forceSpecReset: true, includeRepoMap: true })]);
        flashToast(
          res.source === 'ai_architect'
            ? `AI Architect generated SPEC, ${res.createdIds.length} task(s), +${res.addedGateCount} gate(s)`
            : `Repo-aware fallback plan applied (+${res.addedGateCount} gate(s))`,
        );
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'AI Architect planning failed');
      }
    });
  };

  const handleSerializeScope = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('serialize', async () => {
      try {
        const res = await api.serializeFactoryScope(targetPid);
        await refresh();
        flashToast(
          res.serializedCount > 0
            ? `Conflict-aware scheduler added ${res.serializedCount} ordering edge(s) for overlapping scopes`
            : 'No overlapping parallel scopes detected across queued tasks',
        );
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'Scope serialization failed');
      }
    });
  };

  const handleAddGate = async () => {
    if (!pipeline || !newGateName.trim()) return;
    const resolvedCmd = newGateType === 'browser_qa' && !newGateCmd.trim()
      ? 'auto'
      : newGateCmd.trim();
    if (newGateType !== 'git_clean_commit' && newGateType !== 'browser_qa' && newGateType !== 'ai_review' && !resolvedCmd) {
      flashToast(`Please provide a ${newGateType === 'http_health' ? 'local URL' : newGateType === 'artifact_exists' ? 'file path' : 'shell command'} for this gate`);
      return;
    }
    try {
      await api.createPipelineGate(pipeline.id, {
        name: newGateName.trim(),
        gateType: newGateType,
        command: resolvedCmd,
        required: true,
      });
      setNewGateName('');
      setNewGateCmd('');
      await loadFactoryMeta(pipeline.id);
      flashToast('Verification gate added');
    } catch (err) {
      flashToast(err instanceof Error ? err.message : 'Failed to add gate');
    }
  };

  const handleDetectGates = async () => {
    if (!pipeline) return;
    try {
      const { added } = await api.detectPipelineGates(pipeline.id);
      await loadFactoryMeta(pipeline.id);
      flashToast(added > 0 ? `Added ${added} gate(s) from package.json` : 'No new gates found in package.json');
    } catch (err) {
      flashToast(err instanceof Error ? err.message : 'Failed to detect gates');
    }
  };

  const handleDeleteGate = async (gateId: string) => {
    if (!pipeline) return;
    try {
      await api.deletePipelineGate(gateId);
      await loadFactoryMeta(pipeline.id);
      flashToast('Verification gate removed');
    } catch (err) {
      flashToast(err instanceof Error ? err.message : 'Failed to remove gate');
    }
  };

  const handleStartPreview = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    await withBusy('preview', async () => {
      try {
        const sess = await api.startFactoryPreview(targetPid, previewCmd.trim() || undefined);
        if (activePipelineIdRef.current !== targetPid) return;
        setPreview(sess);
        flashToast(`Live preview running at ${sess.url}`);
        await refresh();
      } catch (err) {
        flashToast(err instanceof Error ? err.message : 'Failed to start preview');
      }
    });
  };

  const handleStopPreview = async () => {
    if (!pipeline) return;
    const targetPid = pipeline.id;
    try {
      await api.stopFactoryPreview(targetPid);
      if (activePipelineIdRef.current !== targetPid) return;
      setPreview(null);
      flashToast('Preview server stopped');
      await refresh();
    } catch (err) {
      flashToast(err instanceof Error ? err.message : 'Failed to stop preview server');
    }
  };

  const handleAddTask = useCallback(
    async (task: Task, stagedFiles?: File[]) => {
      if (!pipeline) return;
      const dependsOn: (string | { taskId: string; condition: DependencyCondition | null })[] =
        task.dependsOn.map((depId) => {
          const cond = task.dependencyConditions?.[depId];
          return cond ? { taskId: depId, condition: cond } : depId;
        });

      const created = await addTask(pipeline.id, {
        name: task.name,
        agentId: task.agentId,
        model: task.model,
        approval: task.approval,
        stage: task.stage,
        dependsOn,
        input: task.input,
        priority: task.priority,
        timeoutMs: task.timeoutMs,
        tags: task.tags,
        useWorktree: task.useWorktree,
        branch: task.branch ?? null,
        autoRetry: task.autoRetry,
      });
      if (stagedFiles?.length && created) {
        await api.uploadFiles(stagedFiles, 'task', created.id, pipeline.id);
      }
      setShowAddTask(false);
    },
    [addTask, pipeline],
  );

  // Derived telemetry metrics
  const stats = useMemo(() => {
    const tasks = pipeline?.tasks ?? [];
    const total = tasks.length;
    const completed = tasks.filter((t) => t.status === 'completed' || t.status === 'skipped').length;
    const running = tasks.filter((t) => t.status === 'running').length;
    const healing = tasks.filter((t) => t.verificationStatus === 'healing').length;
    const spent = pipeline?.totalCostUsd ?? 0;
    const cap = pipeline?.budgetCapUsd ?? null;
    const budgetPct = cap && cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : null;
    return { total, completed, running, healing, spent, cap, budgetPct };
  }, [pipeline]);

  // ─── Empty State: Dormant Luminous Factory Reactor ───
  if (pipelines.length === 0) {
    return (
      <div className="reactor-void relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <DormantReactor
          onAttachExisting={() => onOpenLauncher('bp_existing_repo')}
          onLaunchNew={(bpId) => onOpenLauncher(bpId ?? 'bp_fullstack_saas')}
        />

        <FactoryLauncherModal
          initialBlueprintId={launcherBlueprintId}
          onClose={onCloseLauncher}
          onCreated={(created) => {
            setSelectedPipelineId(created.id);
            setHudMode('reactor');
            void refresh();
          }}
          open={launcherOpen}
        />
      </div>
    );
  }

  return (
    <div className="hud-void font-ui relative flex flex-1 flex-col overflow-hidden text-zinc-100">
      {/* ─── TOP OBSIDIAN HUD TELEMETRY RIBBON ─── */}
      <div className="relative z-20 flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] bg-[#020204]/95 px-4 py-2 backdrop-blur-xl">
        {/* Left: Custom Obsidian Factory Switcher + Status Pulse */}
        <div className="flex items-center gap-1.5">
          <div className="relative">
            <button
              aria-expanded={showFactoryMenu}
              aria-haspopup="listbox"
              aria-label="Select factory"
              className="flex items-center gap-2 rounded-full border border-white/[0.1] bg-[#08090d] py-1.5 pr-2.5 pl-2.5 font-display text-xs font-semibold text-white transition hover:border-white/[0.24]"
              onClick={() => setShowFactoryMenu((v) => !v)}
              type="button"
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  pipeline?.status === 'running'
                    ? 'bg-emerald-400 shadow-[0_0_8px_#10b981]'
                    : 'bg-amber-400',
                )}
              />
              <span className="max-w-[155px] truncate">{pipeline?.name ?? 'Select Factory'}</span>
              <span className="font-mono text-[10px] text-zinc-400 tabular-nums">
                {stats.completed}/{stats.total}
              </span>
              <svg
                aria-hidden="true"
                className={cn(
                  'h-3 w-3 text-zinc-500 transition-transform',
                  showFactoryMenu && 'rotate-180',
                )}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                viewBox="0 0 24 24"
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>

            {showFactoryMenu && (
              <>
                <div
                  aria-hidden="true"
                  className="fixed inset-0 z-30"
                  onClick={() => setShowFactoryMenu(false)}
                />
                <div
                  className="reactor-card absolute top-full left-0 z-40 mt-2 w-64 overflow-hidden rounded-xl border border-white/[0.1] p-1.5 shadow-2xl"
                  role="listbox"
                >
                  {pipelines.map((p) => {
                    const done = p.tasks.filter((t) => t.status === 'completed').length;
                    const active = p.id === pipeline?.id;
                    return (
                      <button
                        key={p.id}
                        aria-selected={active}
                        className={cn(
                          'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition',
                          active
                            ? 'bg-white/[0.09] text-white'
                            : 'text-zinc-300 hover:bg-white/[0.05] hover:text-white',
                        )}
                        onClick={() => {
                          setSelectedPipelineId(p.id);
                          setSelectedTaskId(null);
                          setShowFactoryMenu(false);
                        }}
                        role="option"
                        type="button"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            className={cn(
                              'h-1.5 w-1.5 shrink-0 rounded-full',
                              p.status === 'running' ? 'bg-emerald-400' : 'bg-zinc-500',
                            )}
                          />
                          <span className="truncate font-medium">{p.name}</span>
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-zinc-400 tabular-nums">
                          {done}/{p.tasks.length}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          <button
            className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 font-mono text-[10px] font-semibold tracking-wider text-emerald-300 uppercase transition hover:bg-emerald-500/20"
            onClick={() => onOpenLauncher()}
            type="button"
          >
            + Factory
          </button>

          {pipeline && (
            <button
              className="hidden items-center gap-1.5 rounded-full border border-white/[0.08] bg-[#08090d] px-2.5 py-1.5 font-mono text-[10px] text-zinc-300 uppercase transition hover:border-white/[0.22] sm:inline-flex"
              onClick={() => void handleCycleAutonomy()}
              title="Click to cycle autonomy mode"
              type="button"
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  pipeline.autonomyMode === 'autopilot' && 'bg-emerald-400',
                  pipeline.autonomyMode === 'gates_only' && 'bg-amber-400',
                  (!pipeline.autonomyMode || pipeline.autonomyMode === 'supervised') && 'bg-sky-400',
                )}
              />
              {(pipeline.autonomyMode ?? 'supervised').replace('_', ' ')}
            </button>
          )}
        </div>

        {/* Center: Clear 4-Tab Mode Switcher */}
        <div className="spatial-glass flex items-center gap-0.5 rounded-full p-0.5 text-[11px]">
          {(
            [
              ['reactor', 'Reactor'],
              ['spec_gates', 'Spec & Gates'],
              ['delivery', 'Delivery'],
              ['observatory', 'All Factories'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              className={cn(
                'cursor-pointer rounded-full px-2.5 py-1 font-medium whitespace-nowrap transition',
                hudMode === id
                  ? 'bg-white/14 text-white'
                  : 'text-zinc-400 hover:text-zinc-200',
              )}
              onClick={() => setHudMode(id)}
              type="button"
            >
              {label}
            </button>
          ))}
        </div>

        {/* Right: Telemetry Metrics + Execution Triggers */}
        {pipeline && (
          <div className="flex items-center gap-1.5 text-xs">
            {/* Live Budget & SSE Gauge */}
            <div className="hidden items-center gap-2 rounded-full border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 font-mono text-[10.5px] tabular-nums xl:flex">
              <span className="flex items-center gap-1.5 text-zinc-400">
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    connected ? 'bg-emerald-400' : 'bg-amber-400',
                  )}
                />
                {connected ? 'SSE' : 'SYNC'}
              </span>
              <span className="text-white/15">|</span>
              <span className="text-zinc-200">
                ${stats.spent.toFixed(2)}
                {stats.cap ? <span className="text-zinc-500"> / ${stats.cap}</span> : null}
              </span>
              {stats.healing > 0 && (
                <>
                  <span className="text-white/15">|</span>
                  <span className="text-rose-300">{stats.healing} HEAL</span>
                </>
              )}
            </div>

            {pipeline.status === 'running' ? (
              <button
                className="cursor-pointer rounded-full border border-amber-400/45 bg-amber-500/15 px-3.5 py-1.5 font-mono text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/25"
                onClick={async () => {
                  try {
                    await pausePipeline(pipeline.id);
                  } catch (err) {
                    flashToast(err instanceof Error ? err.message : 'Failed to pause factory');
                  }
                }}
                type="button"
              >
                Pause
              </button>
            ) : (
              <button
                className="cursor-pointer rounded-full bg-amber-500 px-3.5 py-1.5 font-mono text-[11px] font-semibold text-black shadow-[0_0_16px_rgba(245,158,11,0.25)] transition hover:bg-amber-400"
                onClick={async () => {
                  try {
                    const blocked = await runPipeline(pipeline.id);
                    if (blocked) flashToast(blocked);
                  } catch (err) {
                    flashToast(err instanceof Error ? err.message : 'Failed to start factory');
                  }
                }}
                type="button"
              >
                Run
              </button>
            )}

            <button
              className="cursor-pointer rounded-full border border-white/[0.1] bg-[#08090d] px-3 py-1.5 font-mono text-[11px] text-zinc-200 transition hover:border-white/[0.24] hover:text-white"
              onClick={() => {
                setShowAddTask(true);
                setSelectedTaskId(null);
              }}
              type="button"
            >
              + Task
            </button>

            <button
              className={cn(
                'cursor-pointer rounded-full border px-3 py-1.5 font-mono text-[11px] transition',
                showLogs
                  ? 'border-sky-400/45 bg-sky-500/15 text-sky-200'
                  : 'border-white/[0.08] bg-[#08090d] text-zinc-400 hover:border-white/[0.22] hover:text-white',
              )}
              onClick={() => setShowLogs((v) => !v)}
              type="button"
            >
              Logs
            </button>

            <button
              className="cursor-pointer rounded-full border border-white/[0.08] bg-[#08090d] px-3 py-1.5 font-mono text-[11px] text-zinc-400 transition hover:border-white/[0.22] hover:text-white"
              onClick={() => setShowRoutines(true)}
              type="button"
            >
              Routines
            </button>

            <button
              className="cursor-pointer rounded-full border border-white/[0.08] bg-[#08090d] px-3 py-1.5 font-mono text-[11px] text-zinc-400 transition hover:border-white/[0.22] hover:text-white"
              onClick={() => setShowSettings(true)}
              type="button"
            >
              Config
            </button>
          </div>
        )}
      </div>

      {/* Transient Toast / Action Error */}
      {(toast || actionError) && (
        <div className="pointer-events-auto absolute top-16 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-full border border-amber-400/35 bg-[#06070b]/95 px-4 py-1.5 font-mono text-xs text-amber-200 shadow-[0_16px_44px_rgba(0,0,0,0.85)] backdrop-blur-2xl">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-400 shadow-[0_0_8px_#f59e0b]" />
          <span>{actionError || toast}</span>
          <button
            aria-label="Dismiss notification"
            className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/[0.1] hover:text-white"
            onClick={() => {
              setToast(null);
              clearActionError();
            }}
            type="button"
          >
            <svg aria-hidden="true" className="h-3 w-3" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 16 16">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
      )}

      {/* ─── MAIN SPATIAL CONTENT AREA ─── */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {hudMode === 'reactor' && pipeline && (
          pipeline.tasks.length === 0 ? (
            <div className="reactor-void flex flex-1 flex-col items-center justify-center p-6 text-center">
              <div className="reactor-core relative flex h-[240px] w-[240px] flex-col items-center justify-center rounded-full px-6 text-center shadow-[0_0_0_1px_rgba(16,185,129,0.45),0_0_48px_rgba(16,185,129,0.16)]">
                <span className="font-mono text-[10px] tracking-[0.18em] text-emerald-400 uppercase">
                  Factory Provisioned
                </span>
                <h3 className="font-display mt-1 text-lg font-semibold text-white">
                  Synthesize Graph
                </h3>
                <p className="mt-1 text-[11px] text-zinc-400">
                  No agent streams yet.
                </p>
                <button
                  className="mt-4 rounded-full bg-emerald-400 px-4 py-1.5 text-xs font-semibold text-black transition hover:bg-emerald-300"
                  onClick={async () => {
                    try {
                      await api.synthesizeFactoryPlan(pipeline.id);
                      await refresh();
                      flashToast('Synthesized autonomous task graph from blueprint');
                    } catch (err) {
                      flashToast(err instanceof Error ? err.message : 'Failed to synthesize blueprint tasks');
                    }
                  }}
                  type="button"
                >
                  Synthesize Blueprint
                </button>
              </div>
              <button
                className="mt-5 rounded-full border border-white/12 px-4 py-1.5 font-mono text-[11px] text-zinc-400 transition hover:border-white/30 hover:text-white"
                onClick={() => setShowAddTask(true)}
                type="button"
              >
                + Add Custom Task
              </button>
            </div>
          ) : reactorLayout === 'reactor' ? (
            <ReactorCanvas
              agents={agents}
              attentionCount={attentionCount}
              contract={contract}
              gates={gates}
              onApproveTask={(tid) => void approveTask(pipeline.id, tid)}
              onOpenDelivery={() => {
                setDeliveryTab('preview');
                setHudMode('delivery');
              }}
              onOpenFlowGraph={() => setReactorLayout('dag')}
              onOpenGatesOrAttention={() => {
                if (attentionCount > 0) {
                  setShowAttentionPop((v) => !v);
                } else {
                  setHudMode('spec_gates');
                }
              }}
              onRetryTask={(tid) => void retryTask(tid)}
              onRunMergeTrain={() => void handleMergeTrain()}
              onSelectTask={(tid) => setSelectedTaskId((cur) => (cur === tid ? null : tid))}
              onStartTask={(tid) => void startTask(tid)}
              onToggleRun={async () => {
                try {
                  if (pipeline.status === 'running') {
                    await pausePipeline(pipeline.id);
                  } else {
                    const blocked = await runPipeline(pipeline.id);
                    if (blocked) flashToast(blocked);
                  }
                } catch (err) {
                  flashToast(err instanceof Error ? err.message : 'Failed to toggle factory execution');
                }
              }}
              pipeline={pipeline}
              preview={preview}
              selectedTaskId={selectedTaskId}
            />
          ) : (
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex shrink-0 items-center justify-between border-b border-white/[0.06] bg-[#040508]/90 px-5 py-2">
                <span className="font-mono text-[10px] tracking-[0.14em] text-zinc-500 uppercase">
                  Stage Dependency Graph (Same Tasks · Left-to-Right Layout)
                </span>
                <button
                  className="cursor-pointer rounded-full border border-white/[0.12] bg-white/[0.06] px-3 py-1 font-mono text-[10px] text-zinc-200 transition hover:border-white/[0.25] hover:text-white"
                  onClick={() => setReactorLayout('reactor')}
                  type="button"
                >
                  Back to Reactor
                </button>
              </div>
              <TopologyCanvas
                agents={agents}
                onApproveTask={(tid) => void approveTask(pipeline.id, tid)}
                onRejectTask={(tid) => void rejectTask(pipeline.id, tid)}
                onRetryTask={(tid) => void retryTask(tid)}
                onSelectTask={(tid) => setSelectedTaskId((cur) => (cur === tid ? null : tid))}
                onStartTask={(tid) => void startTask(tid)}
                selectedTaskId={selectedTaskId}
                stages={pipeline.stages}
                tasks={pipeline.tasks}
              />
            </div>
          )
        )}

        {/* ─── OBSERVATORY: MULTI-FACTORY COMMAND DECK + LIVE SSE FEED ─── */}
        {hudMode === 'observatory' && (
          <div className="reactor-void flex-1 overflow-y-auto p-6">
            <div className="mx-auto grid max-w-6xl grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-8">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="font-mono text-[10px] tracking-[0.18em] text-zinc-500 uppercase">
                      Multi-Factory Command
                    </div>
                    <h2 className="font-display mt-0.5 text-base font-semibold text-white">
                      Active Factories ({pipelines.length})
                    </h2>
                  </div>
                  <button
                    className="rounded-full bg-emerald-400 px-4 py-1.5 text-xs font-semibold text-black shadow-[0_0_20px_rgba(16,185,129,0.28)] transition hover:bg-emerald-300"
                    onClick={() => onOpenLauncher()}
                    type="button"
                  >
                    + Launch New Factory
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  {pipelines.map((p) => {
                    const doneCount = p.tasks.filter((t) => t.status === 'completed' || t.status === 'skipped').length;
                    const pct = p.tasks.length > 0 ? Math.round((doneCount / p.tasks.length) * 100) : 0;
                    const active = p.id === pipeline?.id;
                    const running = p.status === 'running';
                    const rgb: [number, number, number] = running ? [16, 185, 129] : [245, 158, 11];
                    return (
                      <div
                        key={p.id}
                        className={cn(
                          'reactor-card relative cursor-pointer overflow-hidden rounded-xl py-4 pr-4 pl-5 transition',
                          active && 'ring-1 ring-emerald-400/50',
                        )}
                        onClick={() => {
                          setSelectedPipelineId(p.id);
                          setHudMode('reactor');
                        }}
                        role="button"
                        style={{ borderColor: `rgba(${rgb.join(',')}, ${running ? 0.34 : 0.16})` }}
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            setSelectedPipelineId(p.id);
                            setHudMode('reactor');
                          }
                        }}
                      >
                        <CardEdgeRail energized={running} rgb={rgb} />

                        <div className="flex items-start justify-between gap-2.5">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <div
                              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
                              style={{
                                backgroundColor: `rgba(${rgb.join(',')}, 0.1)`,
                                borderColor: `rgba(${rgb.join(',')}, 0.28)`,
                              }}
                            >
                              <StreamKineticGlyph
                                color={running ? '#6ee7b7' : '#fcd34d'}
                                energized={running}
                                kind={running ? 'backend' : 'architect'}
                              />
                            </div>
                            <div className="min-w-0">
                              <div className="font-display truncate text-sm font-semibold text-white">
                                {p.name}
                              </div>
                              <div className="mt-0.5 line-clamp-1 text-xs text-zinc-500">
                                {p.description || p.workingDir}
                              </div>
                            </div>
                          </div>
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-white/[0.1] bg-white/[0.04] font-mono text-[10px] font-semibold text-zinc-200 tabular-nums">
                            {pct}%
                          </span>
                        </div>

                        <div className="mt-4 h-1 overflow-hidden rounded-full bg-white/[0.07]">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-amber-400 to-emerald-400 transition-all duration-500"
                            style={{ width: `${pct}%` }}
                          />
                        </div>

                        <div className="mt-2.5 flex items-center justify-between font-mono text-[10px] text-zinc-400 tabular-nums">
                          <span>
                            {doneCount}/{p.tasks.length} streams · {p.status}
                          </span>
                          <span>
                            ${(p.totalCostUsd ?? 0).toFixed(2)}
                            {p.budgetCapUsd ? ` / $${p.budgetCapUsd}` : ''}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Right Column: Live SSE Telemetry Stream */}
              <div className="reactor-card relative flex flex-col overflow-hidden rounded-xl py-4 pr-4 pl-5 lg:col-span-4">
                <CardEdgeRail energized={connected} rgb={[56, 189, 248]} />
                <div className="mb-3 flex items-center justify-between border-b border-white/[0.07] pb-2.5">
                  <div className="flex items-center gap-2">
                    <StreamKineticGlyph color="#7dd3fc" energized={connected} kind="qa" />
                    <span className="font-mono text-[10px] tracking-[0.18em] text-sky-300 uppercase">
                      Live SSE Telemetry
                    </span>
                  </div>
                  <span className="font-mono text-[10px] text-emerald-400">
                    {connected ? 'STREAMING' : 'POLLING'}
                  </span>
                </div>

                {events.length === 0 ? (
                  <p className="font-mono text-xs text-zinc-500">
                    Waiting for autonomous execution events... Ignite the Reactor or transmit a Director directive.
                  </p>
                ) : (
                  <div className="max-h-[460px] space-y-2 overflow-y-auto font-mono text-[11px]">
                    {events.map((ev, idx) => (
                      <div
                        key={`${ev.timestamp}-${idx}`}
                        className="rounded-lg border border-white/[0.06] bg-[#040508] p-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-amber-300">{ev.type}</span>
                          <span className="text-[10px] text-zinc-500">
                            {ev.timestamp.slice(11, 19)}
                          </span>
                        </div>
                        <div className="mt-1 truncate text-[10px] text-zinc-400">
                          {String(ev.data.taskName ?? ev.data.pipelineName ?? ev.data.gateName ?? '')}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ─── SPEC, CONTRACTS, BLACKBOARD & VERIFICATION GATES ─── */}
        {hudMode === 'spec_gates' && pipeline && (
          <div className="reactor-void flex-1 overflow-y-auto p-6">
            <div className="mx-auto grid max-w-6xl grid-cols-1 gap-5 lg:grid-cols-12">
              {/* Frozen SPEC.md Editor */}
              <div className="reactor-card relative flex flex-col overflow-hidden rounded-xl py-5 pr-5 pl-6 lg:col-span-7">
                <CardEdgeRail rgb={[16, 185, 129]} steady={contract?.status === 'frozen'} />
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10">
                      <StreamKineticGlyph color="#6ee7b7" kind="architect" />
                    </div>
                    <div className="min-w-0">
                      <div className="font-mono text-[9.5px] tracking-widest text-emerald-400 uppercase">
                        .agentflow/SPEC.md
                      </div>
                      <h3 className="font-display truncate text-sm font-semibold text-white">
                        Specification Contract {contract ? `v${contract.version}` : '(Draft)'}
                      </h3>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {specDirty && (
                      <span className="rounded-full border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 font-mono text-[9.5px] text-amber-300 uppercase">
                        Unsaved
                      </span>
                    )}
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 font-mono text-[9.5px] uppercase',
                        contract?.status === 'frozen'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-amber-500/15 text-amber-300',
                      )}
                    >
                      {contract?.status ?? 'draft'}
                    </span>
                    {specDirty && (
                      <button
                        className="cursor-pointer whitespace-nowrap rounded-full border border-white/[0.12] bg-white/[0.05] px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-white/[0.25] hover:text-white disabled:opacity-50"
                        disabled={isBusy('save_spec')}
                        onClick={() => void handleSaveSpecDraft()}
                        type="button"
                      >
                        {isBusy('save_spec') ? 'Saving...' : 'Save Draft'}
                      </button>
                    )}
                    <button
                      className="cursor-pointer whitespace-nowrap rounded-full border border-sky-400/40 bg-sky-500/12 px-2.5 py-1 text-[11px] font-medium text-sky-200 transition hover:bg-sky-500/22 disabled:opacity-50"
                      disabled={isBusy('ai_plan')}
                      onClick={() => void handleGenerateAiPlan()}
                      title="Ask the Architect LLM to generate SPEC.md, gates, and non-overlapping tasks from your repo"
                      type="button"
                    >
                      {isBusy('ai_plan') ? 'Planning...' : 'AI Architect Plan'}
                    </button>
                    <button
                      className="cursor-pointer whitespace-nowrap rounded-full border border-violet-400/40 bg-violet-500/12 px-2.5 py-1 text-[11px] font-medium text-violet-200 transition hover:bg-violet-500/22 disabled:opacity-50"
                      disabled={isBusy('replan')}
                      onClick={() => void handleTriggerReplan()}
                      title="Inspect live Repo-Map & completed waves to refine remaining queued tasks"
                      type="button"
                    >
                      {isBusy('replan') ? 'Re-Planning...' : 'Re-Plan Waves'}
                    </button>
                    <button
                      className="cursor-pointer whitespace-nowrap rounded-full bg-emerald-400 px-3 py-1 text-[11px] font-semibold text-black transition hover:bg-emerald-300 disabled:opacity-50"
                      disabled={isBusy('freeze')}
                      onClick={() => void handleFreezeSpec()}
                      type="button"
                    >
                      {isBusy('freeze') ? 'Freezing...' : 'Freeze Contract'}
                    </button>
                  </div>
                </div>

                <textarea
                  className="min-h-[320px] flex-1 rounded-xl border border-white/[0.08] bg-[#040508] p-4 font-mono text-xs leading-relaxed text-zinc-200 outline-none focus:border-emerald-400/55"
                  onChange={(e) => {
                    setSpecDraft(e.target.value);
                    setSpecDirty(true);
                  }}
                  placeholder="# Architecture & API Contracts..."
                  value={specDraft}
                />
              </div>

              {/* Right: Verification Gates + Shared Blackboard */}
              <div className="space-y-5 lg:col-span-5">
                {/* Verification Gates */}
                <div className="reactor-card relative space-y-3 overflow-hidden rounded-xl py-5 pr-5 pl-6">
                  <CardEdgeRail rgb={[244, 63, 94]} />
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-rose-500/30 bg-rose-500/10">
                      <StreamKineticGlyph color="#fda4af" kind="qa" />
                    </div>
                    <div className="font-mono text-[10px] tracking-widest text-rose-300 uppercase">
                      Hard Verification Gates ({gates.length})
                    </div>
                  </div>
                  <p className="text-xs text-zinc-400">
                    Tasks cannot complete until required gates pass. Failed gates trigger autonomous self-healing loops.
                  </p>
                  {gates.length === 0 && (
                    <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.07] px-3 py-2 text-xs text-amber-200">
                      No gates yet. Tasks will complete unverified.
                    </p>
                  )}
                  <button
                    className="cursor-pointer rounded-full border border-white/[0.1] bg-white/[0.04] px-3 py-1 font-mono text-[10px] text-zinc-200 transition hover:border-amber-400/50 hover:text-amber-200"
                    onClick={() => void handleDetectGates()}
                    type="button"
                  >
                    Detect from project
                  </button>

                  <div className="space-y-2">
                    {gates.map((g) => (
                      <div
                        key={g.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.07] bg-[#040508] px-3 py-2 font-mono text-xs"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-medium text-white">{g.name}</div>
                          <div className="truncate text-[10px] text-zinc-500">
                            {g.gateType} {g.command ? `— ${g.command}` : ''}
                          </div>
                        </div>
                        <button
                          className="shrink-0 text-[10px] text-rose-400 hover:text-rose-300"
                          onClick={() => void handleDeleteGate(g.id)}
                          type="button"
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>

                  {/* Add Gate Form */}
                  <div className="space-y-2 border-t border-white/[0.07] pt-3">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        className="rounded-lg border border-white/10 bg-[#040508] px-2.5 py-1.5 text-xs text-white placeholder-zinc-500 outline-none focus:border-amber-400/50"
                        onChange={(e) => setNewGateName(e.target.value)}
                        placeholder="Gate name (e.g. Vitest)"
                        value={newGateName}
                      />
                      <Select
                        aria-label="Verification gate type"
                        className="bg-[#040508]"
                        onChange={(e) => setNewGateType(e.target.value as GateType)}
                        size="sm"
                        value={newGateType}
                      >
                        <option value="command">command</option>
                        <option value="git_clean_commit">git_clean_commit</option>
                        <option value="artifact_exists">artifact_exists</option>
                        <option value="http_health">http_health</option>
                        <option value="browser_qa">browser_qa</option>
                        <option value="ai_review">ai_review</option>
                      </Select>
                    </div>
                    {newGateType !== 'git_clean_commit' && (
                      <input
                        className="w-full rounded-lg border border-white/10 bg-[#040508] px-2.5 py-1.5 font-mono text-xs text-white placeholder-zinc-500 outline-none focus:border-amber-400/50"
                        onChange={(e) => setNewGateCmd(e.target.value)}
                        placeholder={
                          newGateType === 'artifact_exists'
                            ? 'Relative paths: .agentflow/SPEC.md, README.md'
                            : newGateType === 'ai_review'
                              ? 'Optional focus: security, error handling'
                            : newGateType === 'browser_qa'
                              ? 'auto (worktree E2E), /route, or http://localhost:4170/'
                              : newGateType === 'http_health'
                                ? 'Local preview URL: http://localhost:4170/'
                                : 'Shell command: npm test'
                        }
                        value={newGateCmd}
                      />
                    )}
                    <button
                      className="w-full rounded-lg border border-amber-500/40 bg-amber-500/15 py-1.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25"
                      onClick={() => void handleAddGate()}
                      type="button"
                    >
                      + Add Verification Gate
                    </button>
                  </div>
                </div>

                {/* Shared Factory Blackboard */}
                <div className="reactor-card relative space-y-3 overflow-hidden rounded-xl py-5 pr-5 pl-6">
                  <CardEdgeRail rgb={[56, 189, 248]} />
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-sky-500/30 bg-sky-500/10">
                      <StreamKineticGlyph color="#7dd3fc" kind="backend" />
                    </div>
                    <div className="font-mono text-[10px] tracking-widest text-sky-300 uppercase">
                      Shared MCP Blackboard ({blackboard.length})
                    </div>
                  </div>
                  {blackboard.length === 0 ? (
                    <p className="font-mono text-xs text-zinc-500">
                      Freeze a contract or send directives to populate shared worker memory.
                    </p>
                  ) : (
                    <div className="max-h-48 space-y-2 overflow-y-auto font-mono text-[11px]">
                      {blackboard.map((b) => (
                        <div key={b.id} className="rounded-lg border border-white/[0.06] bg-[#040508] p-2.5">
                          <div className="flex items-center justify-between">
                            <span className="text-sky-300">[{b.category}] {b.key}</span>
                            <span className="text-[10px] text-zinc-500">{b.updatedAt.slice(11, 19)}</span>
                          </div>
                          <div className="mt-1 line-clamp-2 text-zinc-300">{b.value}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Live AST / Symbol Repo-Map & Conflict-Aware Scope Serializer (3.0) */}
                <div className="reactor-card relative space-y-3 overflow-hidden rounded-xl py-5 pr-5 pl-6">
                  <CardEdgeRail rgb={[167, 139, 250]} steady />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-mono text-[10px] tracking-widest text-violet-300 uppercase">
                      Live Repo-Map{' '}
                      {repoMap
                        ? `(${(repoMap.astMode ?? 'regex').toUpperCase()} · ${repoMap.fileCount} files · ${repoMap.symbolCount} symbols${typeof repoMap.importEdgeCount === 'number' ? ` · ${repoMap.importEdgeCount} edges` : ''})`
                        : ''}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        className="cursor-pointer rounded-full border border-white/[0.12] bg-white/[0.04] px-2.5 py-0.5 font-mono text-[10px] text-zinc-200 transition hover:border-amber-400/50 hover:text-amber-200 disabled:opacity-50"
                        disabled={isBusy('serialize')}
                        onClick={() => void handleSerializeScope()}
                        title="Auto-serialize queued tasks with overlapping ownedPaths"
                        type="button"
                      >
                        {isBusy('serialize') ? 'Checking...' : 'Serialize Scope'}
                      </button>
                      <button
                        className="cursor-pointer rounded-full border border-violet-400/35 bg-violet-500/12 px-2.5 py-0.5 font-mono text-[10px] text-violet-200 transition hover:bg-violet-500/22 disabled:opacity-50"
                        disabled={isBusy('repo_map')}
                        onClick={() => void handleRefreshRepoMap()}
                        type="button"
                      >
                        {isBusy('repo_map') ? 'Indexing...' : 'Refresh Map'}
                      </button>
                    </div>
                  </div>
                  <pre className="max-h-40 overflow-auto rounded-lg border border-white/[0.06] bg-[#040508] p-2.5 font-mono text-[10.5px] leading-relaxed text-zinc-300">
                    {repoMap?.markdown || 'Click "Refresh Map" to generate .agentflow/REPO_MAP.md from this workspace.'}
                  </pre>
                  {replanHistory.length > 0 && (
                    <div className="space-y-1.5 border-t border-white/[0.06] pt-2.5">
                      <div className="font-mono text-[9.5px] tracking-widest text-zinc-400 uppercase">
                        Wave Re-Plan History ({replanHistory.length})
                      </div>
                      <div className="max-h-28 space-y-1.5 overflow-y-auto font-mono text-[10.5px]">
                        {replanHistory.slice(0, 5).map((entry) => (
                          <div key={entry.id} className="rounded-lg border border-white/[0.06] bg-[#040508] px-2.5 py-1.5">
                            <div className="flex items-center justify-between gap-2 text-violet-300">
                              <span>Wave {entry.stageIndex + 1} · {entry.source}</span>
                              <span className="text-[9.5px] text-zinc-500">{entry.createdAt.slice(11, 19)}</span>
                            </div>
                            <div className="mt-0.5 line-clamp-2 text-zinc-300">{entry.summary}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ─── DELIVERY HUB: LIVE PREVIEW + GIT INTEGRATION & MERGE TRAIN ─── */}
        {hudMode === 'delivery' && pipeline && (
          <div className="reactor-void flex flex-1 flex-col overflow-hidden">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] bg-[#040508]/90 px-6 py-3">
              <div>
                <div className="font-mono text-[10px] tracking-[0.16em] text-emerald-400 uppercase">
                  Factory Delivery Hub
                </div>
                <p className="text-xs text-zinc-400">
                  Integrate parallel task branches, preview the live app, and open a delivery PR.
                </p>
              </div>
              <div className="spatial-glass flex items-center gap-0.5 rounded-full p-1 text-[11px]">
                <button
                  className={cn(
                    'cursor-pointer rounded-full px-3.5 py-1 font-medium transition',
                    deliveryTab === 'preview' ? 'bg-white/14 text-white' : 'text-zinc-400 hover:text-zinc-200',
                  )}
                  onClick={() => setDeliveryTab('preview')}
                  type="button"
                >
                  Live Preview &amp; PR
                </button>
                <button
                  className={cn(
                    'cursor-pointer rounded-full px-3.5 py-1 font-medium transition',
                    deliveryTab === 'git' ? 'bg-white/14 text-white' : 'text-zinc-400 hover:text-zinc-200',
                  )}
                  onClick={() => setDeliveryTab('git')}
                  type="button"
                >
                  Git Branches &amp; Merges
                </button>
              </div>
            </div>

            {deliveryTab === 'preview' ? (
              <div className="flex-1 overflow-y-auto p-6">
                <div className="mx-auto max-w-6xl space-y-5">
                  {/* Merge Train & PR Delivery Bar */}
                  <div className="reactor-card relative flex flex-wrap items-center justify-between gap-4 overflow-hidden rounded-xl py-4 pr-5 pl-6">
                    <CardEdgeRail rgb={[16, 185, 129]} />
                    <div className="flex items-center gap-3">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10">
                        <StreamKineticGlyph color="#6ee7b7" kind="release" />
                      </div>
                      <div>
                        <div className="font-mono text-[10px] tracking-widest text-emerald-300 uppercase">
                          Integration &amp; Delivery Pipeline
                        </div>
                        <div className="mt-0.5 font-mono text-xs text-zinc-300">
                          Branch: <span className="text-white">{pipeline.integrationBranch || `pipeline/${pipeline.id}`}</span>
                          <span className="mx-2 text-zinc-600">|</span>
                          Dir: <span className="text-zinc-400">{pipeline.workingDir}</span>
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        className="cursor-pointer rounded-full border border-emerald-400/40 bg-emerald-500/15 px-4 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25 disabled:opacity-50"
                        disabled={isBusy('merge')}
                        onClick={() => void handleMergeTrain()}
                        type="button"
                      >
                        {isBusy('merge') ? 'Merging...' : 'Run Auto-Merge Train'}
                      </button>
                      <button
                        className="cursor-pointer rounded-full border border-amber-400/40 bg-amber-500/15 px-4 py-1.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25 disabled:opacity-50"
                        disabled={isBusy('gh_repo')}
                        onClick={() => void handleProvisionGitHubRepo()}
                        title="Create private GitHub repo via gh CLI, add .github/workflows/ci.yml, and push initial branch"
                        type="button"
                      >
                        {isBusy('gh_repo') ? 'Provisioning...' : 'GitHub Repo & CI'}
                      </button>
                      <button
                        className="cursor-pointer rounded-full border border-sky-400/40 bg-sky-500/15 px-4 py-1.5 text-xs font-semibold text-sky-200 transition hover:bg-sky-500/25 disabled:opacity-50"
                        disabled={isBusy('pr')}
                        onClick={() => void handleDeliverPr()}
                        type="button"
                      >
                        {isBusy('pr') ? (includePrVideo ? 'Recording video...' : 'Opening PR...') : 'Create GitHub PR'}
                      </button>
                      <label
                        className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300"
                        title="Records the app once from the integration branch and links the video in the PR. The local copy is deleted after upload. Needs Playwright."
                      >
                        <input
                          checked={includePrVideo}
                          className="h-3.5 w-3.5 cursor-pointer accent-sky-400"
                          disabled={isBusy('pr')}
                          onChange={(e) => setIncludePrVideo(e.target.checked)}
                          type="checkbox"
                        />
                        Add test video
                      </label>
                      <label className="flex items-center gap-2 text-xs text-zinc-300">
                        After opening
                        <select
                          className="cursor-pointer rounded-full border border-white/10 bg-[#040508] px-3 py-1.5 text-xs text-white outline-none"
                          disabled={isBusy('pr') || isBusy('pr_follow_up')}
                          onChange={(e) => void handleFollowUpChange(e.target.value as DeliveryFollowUp)}
                          title="AgentFlow checks the PR every minute. Fix tasks use the pipeline's budget. It merges only when every CI check has passed."
                          value={openDelivery?.followUp ?? prFollowUp}
                        >
                          <option value="none">Do nothing</option>
                          <option value="fix">Fix CI and reviews</option>
                          <option value="merge">Fix, then merge when CI passes</option>
                        </select>
                      </label>
                      <button
                        className="cursor-pointer rounded-full border border-violet-400/40 bg-violet-500/15 px-4 py-1.5 text-xs font-semibold text-violet-200 transition hover:bg-violet-500/25 disabled:opacity-50"
                        disabled={isBusy('pr_sync')}
                        onClick={() => void handleSyncPrFeedback()}
                        title="Pull GitHub PR review comments and failing CI checks via gh CLI"
                        type="button"
                      >
                        {isBusy('pr_sync') ? 'Syncing PR...' : 'Sync PR Review & CI'}
                      </button>
                    </div>
                    {delivery && (
                      <div className="flex w-full items-center gap-2 border-t border-white/5 pt-3 text-xs" role="status">
                        <span
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            delivery.state === 'attention' ? 'bg-amber-400'
                              : delivery.state === 'merged' ? 'bg-emerald-400'
                                : delivery.state === 'closed' || delivery.followUp === 'none' ? 'bg-zinc-500' : 'bg-sky-400',
                          )}
                        />
                        <a className="shrink-0 text-sky-300 underline" href={delivery.prUrl} rel="noreferrer" target="_blank">
                          PR #{delivery.prNumber}
                        </a>
                        <span className="text-zinc-300">
                          {delivery.detail || (delivery.followUp === 'none' ? 'Not watched.' : 'Checking...')}
                        </span>
                      </div>
                    )}
                  </div>

                  <DeployPanel key={pipeline.id} pipelineId={pipeline.id} />

                  {/* Live Preview Server Control + Embedded Frame */}
                  <div className="reactor-card relative space-y-4 overflow-hidden rounded-xl py-5 pr-5 pl-6">
                    <CardEdgeRail energized={preview?.state === 'running'} rgb={[56, 189, 248]} />
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-sky-500/30 bg-sky-500/10">
                          <StreamKineticGlyph
                            color="#7dd3fc"
                            energized={preview?.state === 'running'}
                            kind="frontend"
                          />
                        </div>
                        <span className="font-display text-sm font-semibold text-white">
                          Live Application Preview
                        </span>
                        {preview?.url && (
                          <a
                            className="font-mono text-xs text-sky-300 underline"
                            href={preview.url}
                            rel="noreferrer"
                            target="_blank"
                          >
                            {preview.url}
                          </a>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <input
                          className="w-48 rounded-full border border-white/10 bg-[#040508] px-3.5 py-1.5 font-mono text-xs text-white placeholder-zinc-500 outline-none"
                          onChange={(e) => setPreviewCmd(e.target.value)}
                          placeholder="auto-detect npm script"
                          value={previewCmd}
                        />
                        {preview?.state === 'running' ? (
                          <button
                            className="cursor-pointer rounded-full border border-rose-500/40 bg-rose-500/15 px-4 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/25"
                            onClick={() => void handleStopPreview()}
                            type="button"
                          >
                            Stop Preview
                          </button>
                        ) : (
                          <button
                            className="cursor-pointer rounded-full bg-amber-500 px-4 py-1.5 text-xs font-semibold text-black hover:bg-amber-400 disabled:opacity-50"
                            disabled={isBusy('preview')}
                            onClick={() => void handleStartPreview()}
                            type="button"
                          >
                            {isBusy('preview') ? 'Starting...' : 'Boot Preview'}
                          </button>
                        )}
                      </div>
                    </div>

                    {preview?.state === 'running' ? (
                      <div className="overflow-hidden rounded-xl border border-white/10 bg-white">
                        <iframe
                          className="h-[420px] w-full"
                          src={preview.url}
                          title="Live App Preview"
                        />
                      </div>
                    ) : (
                      <div className="flex h-64 items-center justify-center rounded-xl border border-dashed border-white/[0.08] bg-[#040508] font-mono text-xs text-zinc-500">
                        Click &quot;Boot Preview&quot; to launch the generated project on an isolated local port (4170-4199).
                      </div>
                    )}

                    {preview?.logs && preview.logs.length > 0 && (
                      <details className="rounded-xl border border-white/[0.08] bg-[#040508]" open={preview.state === 'failed'}>
                        <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-2.5 font-mono text-[10px] font-semibold tracking-[0.14em] text-zinc-400 uppercase hover:text-zinc-200">
                          <span>Preview Server Output ({preview.logs.length} lines)</span>
                          <span className={preview.state === 'failed' ? 'text-rose-400' : 'text-emerald-400'}>
                            {preview.state}
                          </span>
                        </summary>
                        <pre className="max-h-48 overflow-auto border-t border-white/[0.06] px-4 py-3 font-mono text-[11px] leading-relaxed text-zinc-300">
                          {preview.logs.slice(-40).join('\n')}
                        </pre>
                      </details>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <Suspense fallback={null}>
                  <PipelineIntegrationPanel
                    onTaskSelect={(tid) => setSelectedTaskId(tid)}
                    pipeline={pipeline}
                  />
                </Suspense>
              </div>
            )}
          </div>
        )}

        {/* ─── FLOATING BOTTOM DIRECTOR OMNI-CONSOLE + ATTENTION BEACON ─── */}
        {pipeline && hudMode === 'reactor' && (
          <div className="pointer-events-none absolute right-0 bottom-5 left-0 z-20 flex flex-wrap items-center justify-center gap-2.5 px-4">
            <div className="spatial-glass pointer-events-auto flex w-full max-w-xl items-center gap-2.5 rounded-full py-1.5 pr-1.5 pl-4">
              <span className="font-mono text-[11px] font-semibold text-amber-400">DIRECTOR</span>
              <input
                className="flex-1 bg-transparent text-xs text-white placeholder-zinc-500 outline-none"
                onChange={(e) => setDirectiveText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSendDirective();
                }}
                placeholder="Steer factory: add a feature, 'steer <change>', 'budget $25', 'merge', 'pause'..."
                value={directiveText}
              />
              <button
                className="rounded-full bg-amber-500 px-4 py-1.5 text-xs font-semibold text-black transition hover:bg-amber-400 disabled:opacity-50"
                disabled={sendingDirective || !directiveText.trim()}
                onClick={() => void handleSendDirective()}
                type="button"
              >
                {sendingDirective ? '...' : 'Transmit'}
              </button>
            </div>

            {attentionCount > 0 && (
              <button
                className="spatial-glass pointer-events-auto flex items-center gap-2 rounded-full border-amber-400/50 px-3.5 py-2 font-mono text-xs text-amber-200 transition hover:border-amber-300"
                onClick={() => setShowAttentionPop((v) => !v)}
                type="button"
              >
                <span className="relative flex h-2 w-2">
                  <span className="animate-hud-ping absolute inline-flex h-full w-full rounded-full bg-amber-400" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-400" />
                </span>
                {attentionCount} Needs You
              </button>
            )}
          </div>
        )}

        {/* Centered Attention Inbox Modal */}
        <Modal
          accentRgb={[245, 158, 11]}
          className="max-w-[580px]"
          description="Pending approvals, agent questions, supervisor escalations, and budget alerts."
          eyebrow="Operator Attention"
          onOpenChange={setShowAttentionPop}
          open={showAttentionPop}
          title={`Attention Inbox (${attentionCount})`}
        >
          {attention.length === 0 ? (
            <p className="py-4 text-center font-mono text-xs text-zinc-400">
              All autonomous loops running cleanly.
            </p>
          ) : (
            <div className="space-y-2.5">
              {attention.map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border border-white/[0.08] bg-[#08090e] p-3.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">{item.title}</span>
                    <span className="rounded-full border border-amber-400/30 bg-amber-500/12 px-2 py-0.5 font-mono text-[9px] text-amber-300 uppercase">
                      {item.kind.replace('_', ' ')}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-zinc-400">{item.detail}</p>
                  <div className="mt-2.5 flex items-center gap-2">
                    {item.kind === 'approval' && item.taskId && (
                      <button
                        className="cursor-pointer rounded-full bg-amber-500 px-3 py-1 text-[11px] font-semibold text-black transition hover:bg-amber-400"
                        onClick={async () => {
                          try {
                            await approveTask(item.pipelineId, item.taskId!);
                            await refreshAttention();
                          } catch (err) {
                            flashToast(err instanceof Error ? err.message : 'Approval failed');
                          }
                        }}
                        type="button"
                      >
                        Approve
                      </button>
                    )}
                    {item.taskId && (
                      <button
                        className="cursor-pointer rounded-full border border-white/[0.1] bg-white/[0.05] px-3 py-1 text-[11px] text-zinc-200 transition hover:border-white/[0.22] hover:bg-white/[0.1]"
                        onClick={() => {
                          setSelectedPipelineId(item.pipelineId);
                          setSelectedTaskId(item.taskId);
                          setShowAttentionPop(false);
                        }}
                        type="button"
                      >
                        Inspect
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </Modal>
      </div>

      {/* Docked Bottom Activity Log Console (stays open alongside the Reactor without overlapping Director) */}
      {showLogs && (
        <Suspense fallback={null}>
          <LogPanel logs={logs} onClose={() => setShowLogs(false)} />
        </Suspense>
      )}

      {/* ─── UNIFIED OBSIDIAN MODALS (Task, Add Task, Routines, Factory Settings) ─── */}
      {showAddTask && pipeline && (
        <Suspense fallback={null}>
          <AddTaskDrawer
            agents={agents}
            enabledAgentIds={pipeline.enabledAgents}
            onBatchCreate={async (tasks) => {
              try {
                await batchAddTasks(pipeline.id, tasks);
                setShowAddTask(false);
              } catch (err) {
                flashToast(err instanceof Error ? err.message : 'Failed to create tasks');
              }
            }}
            onClose={() => setShowAddTask(false)}
            onRunPipeline={async () => {
              try {
                const blocked = await runPipeline(pipeline.id);
                if (blocked) flashToast(blocked);
              } catch (err) {
                flashToast(err instanceof Error ? err.message : 'Failed to start factory');
              }
            }}
            onSingleCreate={handleAddTask}
            pipelineId={pipeline.id}
            tasks={pipeline.tasks}
          />
        </Suspense>
      )}

      {selectedTask && pipeline && (
        <Suspense fallback={null}>
          <TaskDrawer
            actionMessage={actionError}
            agents={agents}
            onAbort={abortTask}
            onApprove={(tid) => approveTask(pipeline.id, tid)}
            onArchive={async (tid) => {
              try {
                await archiveTask(tid);
                setSelectedTaskId(null);
              } catch (err) {
                flashToast(err instanceof Error ? err.message : 'Failed to archive task');
              }
            }}
            onClose={() => setSelectedTaskId(null)}
            onDelete={async (tid) => {
              try {
                await deleteTask(tid);
                setSelectedTaskId(null);
              } catch (err) {
                flashToast(err instanceof Error ? err.message : 'Failed to delete task');
              }
            }}
            onDismissActionMessage={clearActionError}
            onOpenTask={(tid) => setSelectedTaskId(tid)}
            onRefresh={refresh}
            onReject={(tid) => rejectTask(pipeline.id, tid)}
            onRetry={retryTask}
            onSkip={(tid) => moveTask(pipeline.id, tid, 'skipped')}
            onStart={startTask}
            onUpdate={async (update) => {
              try {
                await api.updateTask(selectedTask.id, update);
                await refresh();
              } catch (err) {
                flashToast(err instanceof Error ? err.message : 'Failed to update task');
              }
            }}
            pipelineId={pipeline.id}
            task={selectedTask}
            tasks={pipeline.tasks}
          />
        </Suspense>
      )}

      {showRoutines && pipeline && (
        <Suspense fallback={null}>
          <RoutinesDrawer
            agents={agents}
            enabledAgentIds={pipeline.enabledAgents}
            onClose={() => setShowRoutines(false)}
            pipelineId={pipeline.id}
          />
        </Suspense>
      )}

      {showSettings && pipeline && (
        <Suspense fallback={null}>
          <PipelineSettingsDrawer
            onClose={() => setShowSettings(false)}
            onDelete={() => {
              setShowSettings(false);
              setDeleteTargetId(pipeline.id);
            }}
            onUpdated={() => {
              setShowSettings(false);
              void refresh();
            }}
            pipeline={pipeline}
          />
        </Suspense>
      )}

      {deleteTargetId && (() => {
        const target = pipelines.find((p) => p.id === deleteTargetId);
        if (!target) return null;
        return (
          <ConfirmDialog
            confirmLabel="Delete Factory"
            message={`Delete "${target.name}" and all related tasks, worktrees, and logs?`}
            onCancel={() => setDeleteTargetId(null)}
            onConfirm={async () => {
              const id = deleteTargetId;
              try {
                await removePipeline(id);
                setDeleteTargetId(null);
                const next = pipelines.filter((p) => p.id !== id);
                setSelectedPipelineId(next[0]?.id ?? '');
                setSelectedTaskId(null);
                flashToast(`Deleted factory "${target.name}"`);
              } catch (err) {
                setDeleteTargetId(null);
                flashToast(err instanceof Error ? err.message : 'Cannot delete factory (stop running tasks first)');
              }
            }}
            title="Delete Factory"
            variant="danger"
          />
        );
      })()}

      {/* Zero-to-One Project Factory Launcher */}
      <FactoryLauncherModal
        initialBlueprintId={launcherBlueprintId}
        onClose={onCloseLauncher}
        onCreated={(created) => {
          setSelectedPipelineId(created.id);
          setHudMode('reactor');
          void refresh();
          flashToast(`Provisioned factory "${created.name}"`);
        }}
        open={launcherOpen}
      />
    </div>
  );
}
