export type TaskStatus = 'queued' | 'running' | 'completed' | 'blocked' | 'awaiting_approval' | 'failed' | 'rejected' | 'paused' | 'skipped' | 'rate_limited' | 'auth_required';
export type TaskType = 'seeded' | 'spawned' | 'planned' | 'system' | 'routine';
export type ScheduleKind = 'hourly' | 'daily' | 'weekly';
export type ApprovalMode = 'auto' | 'manual' | 'on_error';
/** Dynamic model key — stored in DB, not hardcoded */
export type ModelKey = string;
export type TaskPriority = 'urgent' | 'high' | 'medium' | 'low';
export type PageId = 'pipelines' | 'blueprints' | 'agents' | 'models' | 'settings';
export type AutonomyMode = 'autopilot' | 'gates_only' | 'supervised';
export type GateType = 'command' | 'git_clean_commit' | 'artifact_exists' | 'http_health' | 'browser_qa' | 'ai_review';
export type VerificationStatus = 'none' | 'running' | 'passed' | 'healing' | 'failed';
export type LogType = 'info' | 'success' | 'warning' | 'error' | 'model';

export interface ModelConfig {
  label: string;
  color: string;
  bg: string;
  costPer1k: number;
}

export type PipelineViewMode = 'kanban' | 'pipeline';

export interface PipelineStage {
  id: string;
  name: string;
  sortOrder: number;
  color: string;
  maxParallel: number;
}

export interface Routine {
  id: string;
  pipelineId: string;
  name: string;
  agentId: string;
  model: ModelKey;
  approval: ApprovalMode;
  input: string;
  scheduleKind: ScheduleKind;
  /** 'HH:MM' (24h, server local time) — used by daily/weekly */
  scheduleTime: string;
  /** 0=Sunday … 6=Saturday — used by weekly */
  scheduleWeekday: number;
  useWorktree: boolean;
  branch: string | null;
  timeoutMs: number | null;
  priority: TaskPriority | null;
  enabled: boolean;
  lastTriggeredAt: string | null;
  nextTriggerAt: string | null;
  createdAt: string;
  /** IANA timezone the server interprets schedule times in. */
  serverTimeZone: string;
}

export interface DependencyCondition {
  type: 'contains' | 'not_contains' | 'regex' | 'status';
  value: string;
}

export interface Task {
  id: string;
  name: string;
  agentId: string;
  model: ModelKey;
  approval: ApprovalMode;
  status: TaskStatus;
  stage: number;
  dependsOn: string[];
  dependencyConditions?: Record<string, DependencyCondition>;
  input: string;
  originalInput?: string;
  currentInput?: string;
  output: string | null;
  tokens: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsd?: number | null;
  duration: string | null;
  priority: TaskPriority | null;
  timeoutMs: number;
  tags: string[];
  taskType: TaskType;
  sourceTaskId: string | null;
  routineId?: string | null;
  sourceTaskName?: string | null;
  sourceTaskStatus?: TaskStatus | null;
  sourceTaskArchivedAt?: string | null;
  stageId: string | null;
  createdAt: string | null;
  worktreePath: string | null;
  worktreeStatus: string | null;
  interactiveMode?: boolean;
  pendingQuestions?: number;
  userNote?: string;
  useWorktree?: boolean;
  branch?: string | null;
  archivedAt?: string | null;
  autoRetry?: boolean;
  verificationStatus?: VerificationStatus;
  healCount?: number;
  maxHealLoops?: number;
  ownedPaths?: string[];
  escalatedFromModel?: string | null;
}

export interface ExecutionRun {
  id: string;
  taskId: string;
  attempt: number;
  cycleId: string | null;
  attemptNumber: number;
  parentRunId?: string | null;
  triggerType?: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  stdout: string;
  stderr: string;
  tokens: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  costUsd?: number | null;
  pricingSource?: string | null;
  pricingSnapshot?: UsageSnapshot | null;
  durationMs: number;
  exitCode: number | null;
  executorType: string | null;
  model: string | null;
  error: string | null;
  followUpPrompt: string | null;
  isFollowUp: boolean;
  sessionId: string | null;
  providerSessionId?: string | null;
  agentId?: string | null;
  provider?: string | null;
  metadata?: Record<string, unknown>;
  parsedOutput: string | null;
}

export interface TaskCycle {
  id: string;
  taskId: string;
  cycleNumber: number;
  status: string;
  startedAt: string;
  endedAt: string | null;
  startedBy: string | null;
  restartReason: string | null;
  summary: string;
  attemptCount: number;
  lastAttemptAt: string | null;
}

export interface ConversationMessage {
  id: string;
  taskId: string;
  cycleId: string;
  runId: string | null;
  role: 'assistant' | 'system' | 'user';
  messageType: string;
  content: string;
  createdAt: string;
  agentId: string | null;
  provider: string | null;
  modelUsed: string | null;
  meta: Record<string, unknown>;
}

export type ControlRequestStatus = 'pending' | 'approved' | 'denied' | 'timed_out' | 'approved_sent' | 'denied_sent';

export interface ControlRequest {
  id: string;
  taskId: string;
  runId: string;
  toolName: string;
  toolUseId: string | null;
  inputJson: string;
  question: string | null;
  status: ControlRequestStatus;
  responseJson: string | null;
  createdAt: string;
  respondedAt: string | null;
  timeoutAt: string;
}

export interface LogEntry {
  id: number;
  time: string;
  type: LogType;
  msg: string;
}

export interface Pipeline {
  id: string;
  name: string;
  status: TaskStatus;
  created: string;
  description: string;
  rules: string;
  enabledAgents: string[];
  workingDir: string;
  gitBranch?: string | null;
  autonomyMode?: AutonomyMode;
  budgetCapUsd?: number | null;
  blueprintId?: string | null;
  integrationBranch?: string | null;
  previewUrl?: string | null;
  previewPort?: number | null;
  totalTokensUsed: number;
  totalCostUsd?: number;
  tokensByModel: Record<string, number>;
  stages: PipelineStage[];
  logs: LogEntry[];
  tasks: Task[];
}

export interface UsageSnapshot {
  calculatedAt: string;
  costPer1k: number | null;
  label: string | null;
  mode: 'estimated' | 'exact';
  modelId: string | null;
  provider: string | null;
  source: string;
}

export interface UsageSummary {
  avgCostPerTask: number;
  avgTokensPerRun: number;
  runCount: number;
  taskCount: number;
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
}

export interface UsageTimeseriesPoint {
  costUsd: number;
  date: string;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
}

export interface UsageBreakdownRow {
  avgCostPerRun: number;
  avgTokensPerRun: number;
  costUsd: number;
  inputTokens: number;
  key: string;
  label: string;
  outputTokens: number;
  runCount: number;
  taskCount: number;
  tokens: number;
}

export interface TopTaskUsageRow {
  costUsd: number;
  inputTokens: number;
  lastRunAt: string | null;
  outputTokens: number;
  pipelineId: string;
  pipelineName: string;
  runCount: number;
  taskId: string;
  taskName: string;
  tokens: number;
}

export interface UsageAnalytics {
  filters: {
    from: string | null;
    model: string | null;
    pipelineId: string | null;
    provider: string | null;
    to: string | null;
  };
  providers: UsageBreakdownRow[];
  models: UsageBreakdownRow[];
  summary: UsageSummary;
  timeseries: UsageTimeseriesPoint[];
  topTasks: TopTaskUsageRow[];
}

export interface Agent {
  id: string;
  name: string;
  icon: string;
  title: string;
  avatarSeed: string;
  defaultModel: ModelKey;
  escalationModel?: ModelKey | null;
  capabilities?: Record<string, unknown>;
  prompt: string;
}

export interface KanbanColumn {
  id: string;
  label: string;
  color: string;
}

export interface RoutingRule {
  condition: string;
  model: ModelKey;
  reason: string;
}

// ─── Attachments ───

export interface Attachment {
  id: string;
  targetType: 'task' | 'message';
  targetId: string;
  pipelineId: string;
  filename: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

// ─── Breakdown Plan ───

export interface BreakdownTaskPlan {
  name: string;
  agentId: string;
  model: ModelKey;
  approval: ApprovalMode;
  stage: number;
  dependsOn: number[];       // index-based refs into tasks array
  input: string;
  rationale: string;         // AI's reasoning for this task
  priority: TaskPriority | null;
  tags: string[];
  taskType: TaskType;        // planned (core) or spawned (follow-up)
}

export interface BreakdownPlan {
  summary: string;           // overall approach summary
  tasks: BreakdownTaskPlan[];
  reasoning: string;         // why certain agents were included/excluded
}

// ─── AgentFlow 2.0 Autonomous Factory Types ───

export interface VerificationGate {
  id: string;
  pipelineId: string;
  taskId: string | null;
  stageIndex: number | null;
  name: string;
  gateType: GateType;
  command: string;
  required: boolean;
  timeoutMs: number;
  sortOrder: number;
  enabled: boolean;
  createdAt: string;
}

export interface GateRunRecord {
  id: string;
  gateId: string;
  gateName?: string;
  gateType?: GateType;
  pipelineId: string;
  taskId: string;
  runId: string | null;
  attemptNumber: number;
  status: 'passed' | 'failed' | 'timeout' | 'skipped';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  createdAt: string;
  modelUsed?: string | null;
  costUsd?: number;
}

export interface VerificationSummary {
  passed: boolean;
  requiredFailed: GateRunRecord[];
  optionalFailed: GateRunRecord[];
  runs: GateRunRecord[];
  totalGates: number;
}

export interface AttentionItem {
  id: string;
  kind: 'approval' | 'question' | 'auth_required' | 'verification_failed' | 'budget' | 'delivery' | 'deploy';
  severity: 'high' | 'medium' | 'info';
  pipelineId: string;
  pipelineName: string;
  taskId: string | null;
  taskName: string | null;
  title: string;
  detail: string;
  createdAt: string;
  meta?: Record<string, unknown>;
}

export interface BudgetStatus {
  pipelineId: string;
  spentUsd: number;
  capUsd: number | null;
  percent: number | null;
  state: 'unlimited' | 'ok' | 'warning' | 'exceeded';
}

export interface BlueprintStageDef {
  name: string;
  color: string;
  maxParallel: number;
}

export interface BlueprintGateDef {
  name: string;
  gateType: GateType;
  command: string;
  stageIndex: number | null;
  required: boolean;
  timeoutMs: number;
}

export interface BlueprintTaskTemplate {
  name: string;
  agentId: string;
  stage: number;
  dependsOnIndices: number[];
  ownedPaths: string[];
  promptTemplate: string;
  tags: string[];
}

export interface BlueprintConfig {
  stages: BlueprintStageDef[];
  enabledAgents: string[];
  defaultGates: BlueprintGateDef[];
  defaultRules: string;
  previewCommand?: string;
  taskTemplates: BlueprintTaskTemplate[];
}

export interface FactoryBlueprint {
  id: string;
  name: string;
  description: string;
  category: string;
  isBuiltin: boolean;
  autonomyMode: AutonomyMode;
  defaultBudgetUsd: number | null;
  config: BlueprintConfig;
  createdAt: string;
  updatedAt: string;
}

export interface ClarificationQuestion {
  id: string;
  question: string;
  options: string[];
  answer?: string;
}

export interface PipelineContract {
  id: string;
  pipelineId: string;
  version: number;
  status: 'draft' | 'frozen';
  specMarkdown: string;
  acceptanceCriteria: string[];
  clarifications: ClarificationQuestion[];
  createdAt: string;
  frozenAt: string | null;
}

export interface BlackboardEntry {
  id: string;
  pipelineId: string;
  taskId: string | null;
  agentId: string | null;
  category: string;
  key: string;
  value: string;
  createdAt: string;
  updatedAt: string;
}

export interface MergeTrainResult {
  pipelineId: string;
  integrationBranch: string;
  mergedTaskIds: string[];
  skippedTaskIds: string[];
  conflictTaskId: string | null;
  conflictFiles: string[];
  fixerTaskId: string | null;
  headCommit: string | null;
}

export interface DirectiveResult {
  action: 'paused' | 'resumed' | 'budget_updated' | 'merge_train' | 'task_steered' | 'task_injected';
  summary: string;
  taskId?: string;
  details?: Record<string, unknown>;
}

export interface PreviewSession {
  pipelineId: string;
  port: number;
  url: string;
  command: string;
  state: 'starting' | 'running' | 'stopped' | 'failed';
  startedAt: string;
  logs: string[];
}

export interface TelemetryEvent {
  type: string;
  data: Record<string, unknown>;
  timestamp: string;
}

export type PlaybookCategory = 'lesson' | 'style' | 'fix' | 'architecture' | 'security';

export interface PlaybookEntry {
  id: string;
  title: string;
  category: PlaybookCategory;
  triggerPattern: string;
  guidance: string;
  sourcePipelineId: string | null;
  sourceTaskId: string | null;
  confidence: number;
  usageCount: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type PolicyAction = 'allow' | 'warn' | 'require_approval' | 'block';
export type PolicyCategory = 'dependency' | 'database' | 'secrets' | 'git_push' | 'deploy' | 'network';

export interface GuardrailPolicy {
  id: string;
  name: string;
  category: PolicyCategory;
  pattern: string;
  action: PolicyAction;
  description: string;
  enabled: boolean;
  createdAt: string;
}

export interface TaskCheckpoint {
  id: string;
  pipelineId: string;
  taskId: string;
  runId: string | null;
  label: string;
  gitSha: string;
  branchName: string;
  worktreePath: string | null;
  taskStatus: string;
  summary: string;
  createdAt: string;
}

export interface GateArtifact {
  id: string;
  gateRunId: string;
  pipelineId: string;
  taskId: string;
  kind: 'screenshot' | 'console_log' | 'network_log';
  filePath: string;
  mimeType: string;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface SandboxStatus {
  available: boolean;
  codexAuth?: 'api_key' | 'login_file' | 'disabled' | 'missing_file' | 'unsupported_image';
  claudeAuth?: 'api_key' | 'oauth_token' | 'keychain' | 'disabled' | 'unsupported_profile' | 'unsupported_image';
  enabled: boolean;
  agentSandboxEnabled?: boolean;
  image: string;
  agentImage?: string;
  agentImageReady?: boolean;
  dockerfilePresent?: boolean;
  networkMode: string;
  memoryLimit: string;
  cpuLimit: string;
  dockerVersion: string | null;
  reason?: string;
}

export interface SandboxBuildResult {
  ok: boolean;
  image: string;
  durationMs: number;
  output: string;
}

export interface PlaywrightStatus {
  installed: boolean;
  installCommand: string;
  note: string;
}

export interface WebhookDelivery {
  id: string;
  source: string;
  eventType: string;
  deliveryId: string | null;
  externalRef: string;
  pipelineId: string | null;
  status: string;
  summary: string;
  createdAt: string;
}

export interface DurableQueueStatus {
  leaseOwner: string;
  autoResumeEnabled: boolean;
  counts: {
    pending: number;
    leased: number;
    completed: number;
    failed: number;
    cancelled: number;
  };
  staleLeaseCount: number;
}

export interface ModelPerformanceStat {
  model: string;
  provider: string;
  totalRuns: number;
  passFirstTry: number;
  passAfterHeal: number;
  failures: number;
  rateLimits: number;
  authErrors: number;
  passAt1Rate: number;
  overallPassRate: number;
  avgDurationMs: number;
  avgCostUsd: number;
  inCooldown: boolean;
}

export interface EvalCaseResult {
  id: string;
  category: string;
  name: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}

export interface EvalRunRecord {
  id: string;
  suiteName: string;
  status: string;
  totalCases: number;
  passedCases: number;
  passAt1: number;
  avgDurationMs: number;
  totalCostUsd: number;
  cases: EvalCaseResult[];
  createdAt: string;
}

export interface BlueprintEvalStat {
  blueprintId: string;
  factoryCount: number;
  completedFactories: number;
  totalTasks: number;
  completedTasks: number;
  avgCostUsd: number;
  totalHealLoops: number;
}

export interface FactoryEvalScorecard {
  windowDays: number;
  summary: {
    totalTrackedRuns: number;
    globalPassAt1: number;
    overallPassRate: number;
    selfHealRecoveryRate: number;
    totalFailovers: number;
    totalScopeViolations: number;
    totalReplans: number;
  };
  models: ModelPerformanceStat[];
  blueprints?: BlueprintEvalStat[];
  recentEvalRuns: EvalRunRecord[];
}

export interface ReplanHistoryEntry {
  id: string;
  pipelineId: string;
  stageIndex: number;
  source: 'ai_architect' | 'heuristic';
  summary: string;
  mutations: {
    updatedTaskIds: string[];
    addedTaskIds: string[];
    cancelledTaskIds: string[];
    serializedEdges: number;
  };
  createdAt: string;
}

export interface RepoMapSummary {
  workingDir: string;
  gitHead: string | null;
  astMode?: 'typescript' | 'regex';
  fileCount: number;
  symbolCount: number;
  routeCount: number;
  importEdgeCount?: number;
  markdown: string;
  generatedAt: string;
  writtenPath: string | null;
}

export interface DynamicReplanResult {
  pipelineId: string;
  stageIndex: number;
  skipped: boolean;
  skipReason?: string;
  source: 'ai_architect' | 'heuristic';
  summary: string;
  updatedTaskIds: string[];
  addedTaskIds: string[];
  cancelledTaskIds: string[];
  serializedEdges: number;
}

export type DeliveryFollowUp = 'none' | 'fix' | 'merge';

export interface DeliveryWatch {
  pipelineId: string;
  prUrl: string;
  prNumber: number;
  followUp: DeliveryFollowUp;
  state: 'watching' | 'fixing' | 'attention' | 'merged' | 'closed';
  detail: string;
  updatedAt: string;
}

export interface DeployConfig {
  command: string;
  healthUrl: string;
  healthText: string;
  autoDeploy: boolean;
}

export interface Deployment {
  id: string;
  pipelineId: string;
  commit: string | null;
  trigger: 'manual' | 'merge';
  status: 'queued' | 'deploying' | 'checking' | 'rolling_back' | 'healthy' | 'failed' | 'rolled_back' | 'down' | 'unknown';
  detail: string;
  output: string;
  createdAt: string;
  finishedAt: string | null;
}

export interface PrFeedbackSyncResult {
  pipelineId: string;
  prNumber: number | null;
  prUrl: string | null;
  failingChecks: string[];
  reviewCommentsCount: number;
  fixerTaskId: string | null;
  summary: string;
}

export interface TaskLiveDiff {
  taskId: string;
  workingDir: string;
  branch: string | null;
  changedFilesCount: number;
  changedFiles: string[];
  diffStat: string;
  diff: string;
  truncated: boolean;
  capturedAt: string;
}

export interface SteerTaskResult {
  taskId: string;
  wasRunning: boolean;
  status: string;
  summary: string;
}

export interface GitHubDeliveryStatus {
  pipelineId: string;
  ghInstalled: boolean;
  ghAuthenticated: boolean;
  hasOriginRemote: boolean;
  originUrl: string | null;
  ciWorkflowExists: boolean;
  defaultBranch: string;
}

export interface ProvisionGitHubRepoResult {
  pipelineId: string;
  repoName: string;
  repoUrl: string | null;
  visibility: 'private' | 'public';
  ciCreated: boolean;
  pushed: boolean;
  summary: string;
}

export interface LiveBenchmarkScenario {
  id: string;
  name: string;
  category: 'feature' | 'data_structure' | 'bugfix';
  description: string;
  estimatedDurationSec: number;
}

export interface RemoteAuthStatus {
  authRequired: boolean;
  authenticated: boolean;
  remoteAuthEnabled: boolean;
  envTokenActive: boolean;
  hasStoredToken: boolean;
  bindHost: string;
  allowedOrigins: string[];
}
