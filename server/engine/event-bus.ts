import { EventEmitter } from 'events';
import { getDb } from '../db/connection.js';

export interface TaskEvent {
  taskId: string;
  pipelineId: string;
  taskName: string;
  status: string;
}

export interface PipelineEvent {
  pipelineId: string;
  pipelineName: string;
  status: string;
}

export interface GateEvent extends TaskEvent {
  gateId: string;
  gateName: string;
  gateType: string;
  durationMs?: number;
  exitCode?: number | null;
  error?: string;
}

export interface EventMap {
  'task:started': TaskEvent;
  'task:auto_retry': TaskEvent & { retryCount: number; maxRetries: number };
  'task:completed': TaskEvent & { output: string; tokens: number; durationMs: number };
  'task:failed': TaskEvent & { error: string; attempt: number };
  'task:blocked': TaskEvent & { reason: string };
  'task:approval_needed': TaskEvent;
  'task:hook_failed': TaskEvent & { hook: string; exitCode: number; stderr: string };
  'task:merge_conflict': TaskEvent & { conflictFiles: string[]; fixerTaskId: string };
  'task:question': TaskEvent & { requestId: string; toolName: string; question: string | null };
  'task:spawn_missing': TaskEvent & { message: string };
  'task:spawned': TaskEvent & { sourceTaskId: string; spawnedCount: number };
  'task:rate_limited': TaskEvent & { resumeAt: string };
  'task:rate_limit_resumed': TaskEvent;
  'task:auth_required': TaskEvent & { provider: string; matched: string };
  // AgentFlow 2.0 Autonomous Factory telemetry events
  'gate:started': GateEvent;
  'gate:passed': GateEvent;
  'gate:failed': GateEvent;
  'task:healing': TaskEvent & { healCount: number; maxHealLoops: number; failedGates: string[]; model: string };
  'task:escalated': TaskEvent & { fromModel: string; toModel: string; reason: string };
  'task:thrash_detected': TaskEvent & { reason: string; signature: string };
  'task:live_tool': TaskEvent & { toolName: string; summary: string };
  'pipeline:started': PipelineEvent;
  'pipeline:stage_advanced': PipelineEvent & { stage: number };
  'pipeline:completed': PipelineEvent;
  'pipeline:failed': PipelineEvent;
  'pipeline:budget_warning': PipelineEvent & { spentUsd: number; capUsd: number; percent: number };
  'pipeline:budget_exceeded': PipelineEvent & { spentUsd: number; capUsd: number };
  'merge_train:updated': PipelineEvent & { stage: number; branch: string; mergedCount: number; totalCount: number; state: string };
  'director:directive': PipelineEvent & { directive: string; action: string };
  'preview:status': PipelineEvent & { url: string | null; port: number | null; state: 'starting' | 'running' | 'stopped' | 'failed' };
  'blackboard:updated': TaskEvent & { entriesCount: number };
  'factory:delivered': PipelineEvent & {
    integrationBranch: string | null;
    finalGatesPassed: boolean;
    previewUrl: string | null;
    summary: string;
  };
  'supervisor:intervention': PipelineEvent & {
    taskId: string;
    taskName: string;
    action: 'recovery_task_injected' | 'escalated_attention';
    reason: string;
    recoveryTaskId?: string;
  };
  'playbook:recorded': PipelineEvent & {
    playbookId: string;
    title: string;
    category: string;
  };
  'policy:triggered': TaskEvent & {
    policyId: string;
    policyName: string;
    category: string;
    action: 'warn' | 'require_approval' | 'block';
    matchedText: string;
  };
  'checkpoint:created': TaskEvent & {
    checkpointId: string;
    label: string;
    gitSha: string;
  };
  'webhook:received': PipelineEvent & {
    source: string;
    eventType: string;
    externalRef: string;
    action: string;
  };
  // AgentFlow 3.0 autonomous reliability, scope, replanning, PR feedback & eval events
  'queue:recovered': {
    recoveredTasks: number;
    expiredLeases: number;
    requeuedPipelines: string[];
  };
  'model:failover': TaskEvent & {
    fromModel: string;
    toModel: string;
    fromProvider: string;
    toProvider: string;
    reason: string;
  };
  'scope:violation': TaskEvent & {
    mode: 'warn' | 'strict';
    violatingFiles: string[];
    ownedPaths: string[];
  };
  'factory:replanned': PipelineEvent & {
    stageIndex: number;
    source: 'ai_architect' | 'heuristic';
    updatedCount: number;
    addedCount: number;
    cancelledCount: number;
    summary: string;
  };
  'pr:feedback_received': PipelineEvent & {
    prNumber: number;
    kind: 'review' | 'comment' | 'ci_failure';
    fixerTaskId: string | null;
    summary: string;
  };
  'delivery:attention': PipelineEvent & { prNumber: number; prUrl: string; detail: string };
  'delivery:merged': PipelineEvent & { prNumber: number; prUrl: string; detail: string };
  'deploy:healthy': PipelineEvent & { deploymentStatus: string; detail: string };
  'deploy:problem': PipelineEvent & { deploymentStatus: string; detail: string };
  'eval:completed': {
    evalId: string;
    suiteName: string;
    passAt1: number;
    totalCases: number;
    passedCases: number;
  };
}

export type EventName = keyof EventMap;

export interface WildcardEventPayload<K extends EventName = EventName> {
  type: K;
  data: EventMap[K];
  timestamp: string;
}

type WildcardListener = (event: WildcardEventPayload) => void;

class AgentFlowEventBus {
  private emitter = new EventEmitter();
  private wildcardListeners = new Set<WildcardListener>();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit<K extends EventName>(event: K, data: EventMap[K]): void {
    const timestamp = new Date().toISOString();

    // Persist to SQLite for audit trail (non-blocking, skip high-frequency live_tool events)
    if (event !== 'task:live_tool') {
      try {
        const db = getDb();
        let payload = data;
        if (event === 'task:completed') {
          const d = data as EventMap['task:completed'];
          payload = { ...d, output: d.output?.slice(0, 500) ?? '' } as EventMap[K];
        }
        db.prepare(
          'INSERT INTO events (event_type, payload, created_at) VALUES (?, ?, ?)'
        ).run(event, JSON.stringify(payload), timestamp);
      } catch {
        // DB write failure should not break event flow
      }
    }

    this.emitter.emit(event, data);

    if (this.wildcardListeners.size > 0) {
      const envelope: WildcardEventPayload<K> = { type: event, data, timestamp };
      for (const listener of this.wildcardListeners) {
        try {
          listener(envelope);
        } catch {
          // Listener failure must never disrupt execution engine
        }
      }
    }
  }

  on<K extends EventName>(event: K, listener: (data: EventMap[K]) => void): void {
    this.emitter.on(event, listener);
  }

  off<K extends EventName>(event: K, listener: (data: EventMap[K]) => void): void {
    this.emitter.off(event, listener);
  }

  once<K extends EventName>(event: K, listener: (data: EventMap[K]) => void): void {
    this.emitter.once(event, listener);
  }

  onAny(listener: WildcardListener): () => void {
    this.wildcardListeners.add(listener);
    return () => {
      this.wildcardListeners.delete(listener);
    };
  }

  /** Clean up old consumed events (called by cleanup service) */
  pruneEvents(retentionDays: number = 30): number {
    const db = getDb();
    const cutoff = new Date(Date.now() - retentionDays * 86400000).toISOString();
    const result = db.prepare('DELETE FROM events WHERE created_at < ?').run(cutoff);
    return result.changes;
  }
}

// Singleton
export const eventBus = new AgentFlowEventBus();
