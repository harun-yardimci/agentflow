import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getDb } from '../server/db/connection.js';
import * as pipelineService from '../server/services/pipeline-service.js';
import * as taskService from '../server/services/task-service.js';
import * as contextService from '../server/services/context-service.js';
import * as routineService from '../server/services/routine-service.js';
import { triggerRoutine } from '../server/engine/routine-scheduler.js';
import { buildAllowResponse, buildDenyResponse } from '../server/executor/control-protocol.js';
import { pausePipeline, retryTask, abortTask, resumeTask } from '../server/engine/pipeline-runner.js';
import { resolveApiPortForDev } from '../server/config/ports.js';
import { getLatestContract } from '../server/services/spec-planner-service.js';
import {
  handleDirectorDirective,
  listBlackboard,
  upsertBlackboardEntry,
} from '../server/engine/director-service.js';
import {
  createVerificationGate,
  deleteVerificationGate,
  listPipelineGates,
  listTaskGateRuns,
} from '../server/engine/verification-runner.js';
import { addDetectedGates } from '../server/services/gate-detection-service.js';
import { GateFieldsSchema } from '../server/types/api.js';
import { createPlaybook, listPlaybooks } from '../server/services/playbook-service.js';
import { forkTaskFromCheckpoint, listTaskCheckpoints } from '../server/services/checkpoint-service.js';
import { getDockerSandboxStatus } from '../server/executor/docker-sandbox.js';
import { getDurableQueueStatus } from '../server/engine/durable-queue.js';
import { ensureRepoMapAstReady, generateRepoMap } from '../server/services/repo-map-service.js';
import { runWaveDynamicReplan } from '../server/engine/dynamic-replanner.js';
import { getFactoryEvalScorecard, runFactoryEvalSuite } from '../server/services/eval-service.js';
import { syncPrFeedbackViaGh } from '../server/services/pr-feedback-service.js';
import { provisionGitHubRepository } from '../server/services/github-delivery-service.js';
import { resolveActiveApiToken } from '../server/middleware/auth-middleware.js';

function buildInternalApiHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const active = resolveActiveApiToken();
  if (active.enabled && active.token) {
    headers.Authorization = `Bearer ${active.token}`;
  }
  return headers;
}

// Resolve API port: env override > persisted app port + 1 in dev.
function resolveApiPort(): number {
  if (process.env.AGENTFLOW_PORT) return parseInt(process.env.AGENTFLOW_PORT, 10);
  return resolveApiPortForDev();
}
// Use 127.0.0.1 (not "localhost") to match the backend's loopback bind — on
// IPv6-first hosts "localhost" can resolve to ::1 and miss the IPv4-only listener.
const API_BASE = `http://127.0.0.1:${resolveApiPort()}/api`;

export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'agentflow',
    version: '3.0.0',
  });

  // ─── Pipeline Tools ───

  server.tool(
    'list_pipelines',
    'List all pipelines with their tasks and logs',
    {},
    async () => {
      try {
        const pipelines = pipelineService.listPipelines();
        return { content: [{ type: 'text', text: JSON.stringify(pipelines, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_pipeline',
    'Get a pipeline by ID with full details',
    { id: z.string().describe('Pipeline ID') },
    async ({ id }) => {
      try {
        const pipeline = pipelineService.getPipeline(id);
        return { content: [{ type: 'text', text: JSON.stringify(pipeline, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'create_pipeline',
    'Create a new pipeline. Test, lint and build gates are detected from package.json. For other projects pass gates, or tasks complete unverified',
    {
      name: z.string().describe('Pipeline name'),
      workingDir: z.string().trim().min(1).describe('Working directory path'),
      tasks: z.array(z.object({
        name: z.string(),
        agentId: z.string(),
        model: z.string().describe('Model key (e.g. claude:sonnet, gemini:2.5-pro, codex:gpt-6-sol)'),
        approval: z.enum(['auto', 'manual', 'on_error']).default('auto'),
        stage: z.number(),
        dependsOn: z.array(z.string()),
        input: z.string(),
      })).optional().describe('Optional initial tasks'),
      autonomyMode: z.enum(['supervised', 'gates_only', 'autopilot']).optional().describe('Defaults to supervised'),
      gates: z.array(GateFieldsSchema).max(20).optional().describe('Checks every task must pass, e.g. { name: "Tests", command: "./native-tests.sh" }'),
      autoGates: z.boolean().optional().describe('Set false to skip gate detection'),
    },
    async ({ name, workingDir, tasks, autonomyMode, gates, autoGates }) => {
      try {
        const pipeline = pipelineService.createPipeline({
          name,
          workingDir,
          tasks,
          autonomyMode,
          gates,
          autoGates,
        });
        return { content: [{ type: 'text', text: JSON.stringify(pipeline, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'delete_pipeline',
    'Delete a pipeline by ID',
    { id: z.string().describe('Pipeline ID') },
    async ({ id }) => {
      try {
        pipelineService.deletePipeline(id);
        return { content: [{ type: 'text', text: `Pipeline ${id} deleted` }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Task Tools ───

  server.tool(
    'add_task',
    'Add a task to a pipeline',
    {
      pipelineId: z.string().describe('Pipeline ID'),
      name: z.string().describe('Task name'),
      agentId: z.string().describe('Agent ID'),
      model: z.string().describe('Model key (e.g. claude:sonnet, gemini:2.5-pro, codex:gpt-6-sol)').default('claude:sonnet'),
      approval: z.enum(['auto', 'manual', 'on_error']).default('auto'),
      stage: z.number().default(0).describe('Stage/run order (0-based)'),
      dependsOn: z.array(z.union([
        z.string(),
        z.object({
          taskId: z.string(),
          condition: z.object({
            type: z.enum(['contains', 'not_contains', 'regex', 'status']),
            value: z.string(),
          }).nullable().default(null),
        }),
      ])).default([]).describe('Task IDs (or {taskId, condition} objects) this depends on'),
      input: z.string().default('').describe('Input prompt for the task'),
      priority: z.enum(['urgent', 'high', 'medium', 'low']).nullable().default(null).describe('Task priority'),
      tags: z.array(z.string()).default([]).describe('Free-form text tags'),
      useWorktree: z.boolean().default(true).describe('If false, task runs in project dir without worktree isolation'),
      branch: z.string().nullable().default(null).describe('Git ref to base worktree on (e.g. "main", "feature/x")'),
      autoRetry: z.boolean().default(false).describe('If true, automatically retry on failure with error feedback'),
    },
    async ({ pipelineId, ...taskData }) => {
      try {
        const task = taskService.createTask(pipelineId, taskData);
        return { content: [{ type: 'text', text: JSON.stringify(task, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'approve_task',
    'Approve a pending task (sets it to running)',
    { taskId: z.string().describe('Task ID') },
    async ({ taskId }) => {
      try {
        const task = taskService.approveTask(taskId);
        // Enqueue for real execution in worker pool (like REST route does)
        try {
          resumeTask(taskId);
        } catch {
          // Worker pool may not be available in stdio mode — task is still approved in DB
        }
        return { content: [{ type: 'text', text: JSON.stringify(task, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'reject_task',
    'Reject a task (sets it to failed)',
    { taskId: z.string().describe('Task ID') },
    async ({ taskId }) => {
      try {
        const task = taskService.rejectTask(taskId);
        return { content: [{ type: 'text', text: JSON.stringify(task, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'move_task',
    'Move a task to a different status',
    {
      taskId: z.string().describe('Task ID'),
      status: z.enum(['queued', 'running', 'completed', 'failed', 'awaiting_approval', 'blocked', 'skipped']).describe('Target status'),
    },
    async ({ taskId, status }) => {
      try {
        const result = taskService.moveTask(taskId, status);

        // Enqueue cascaded tasks into the worker pool
        for (const cascadedId of result.cascaded) {
          try { resumeTask(cascadedId); } catch { /* best effort */ }
        }

        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'delete_task',
    'Delete a task from its pipeline',
    { taskId: z.string().describe('Task ID') },
    async ({ taskId }) => {
      try {
        taskService.deleteTask(taskId);
        return { content: [{ type: 'text', text: `Task ${taskId} deleted` }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Agent Tools ───

  server.tool(
    'list_agents',
    'List all available agents',
    {},
    async () => {
      try {
        const db = getDb();
        const agents = db.prepare('SELECT * FROM agents ORDER BY name').all();
        return { content: [{ type: 'text', text: JSON.stringify(agents, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'update_agent',
    'Update an agent\'s configuration',
    {
      id: z.string().describe('Agent ID'),
      name: z.string().optional(),
      icon: z.string().optional(),
      defaultModel: z.string().describe('Model key (e.g. claude:sonnet, gemini:2.5-pro, codex:gpt-6-sol)').optional(),
      prompt: z.string().optional(),
    },
    async ({ id, ...update }) => {
      try {
        const db = getDb();
        const fields: string[] = [];
        const values: unknown[] = [];
        if (update.name !== undefined) { fields.push('name = ?'); values.push(update.name); }
        if (update.icon !== undefined) { fields.push('icon = ?'); values.push(update.icon); }
        if (update.defaultModel !== undefined) { fields.push('default_model = ?'); values.push(update.defaultModel); }
        if (update.prompt !== undefined) { fields.push('prompt = ?'); values.push(update.prompt); }

        if (fields.length > 0) {
          values.push(id);
          db.prepare(`UPDATE agents SET ${fields.join(', ')} WHERE id = ?`).run(...values);
        }
        const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
        if (!agent) {
          return { content: [{ type: 'text', text: `Error: Agent not found: ${id}` }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify(agent, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Execution Tools ───

  server.tool(
    'run_pipeline',
    'Start a pipeline execution via the backend worker pool',
    { pipelineId: z.string().describe('Pipeline ID') },
    async ({ pipelineId }) => {
      try {
        // Call backend API so the worker pool picks up tasks
        const res = await fetch(`${API_BASE}/execution/${pipelineId}/run`, {
          method: 'POST',
          headers: buildInternalApiHeaders(),
        });

        if (!res.ok) {
          const body = await res.json().catch(() => ({ error: res.statusText }));
          return { content: [{ type: 'text', text: `Error: ${(body as { error: string }).error ?? `HTTP ${res.status}`}` }], isError: true };
        }

        const result = await res.json() as { started: string[]; pending: string[]; message: string };
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        // Fallback to direct DB if backend is not running
        const db = getDb();
        const tasks = db.prepare('SELECT * FROM tasks WHERE pipeline_id = ?').all(pipelineId) as { id: string; name: string; status: string; approval: string }[];
        const allDeps = db.prepare(
          `SELECT * FROM task_deps WHERE task_id IN (${tasks.map(() => '?').join(',') || "'_'"})`
        ).all(...tasks.map((t) => t.id)) as { task_id: string; depends_on_task_id: string }[];

        const started: string[] = [];
        const run = db.transaction(() => {
          for (const task of tasks) {
            if (task.status !== 'queued') continue;
            const deps = allDeps.filter((d) => d.task_id === task.id);
            if (deps.length > 0) continue;
            const newStatus = task.approval === 'auto' ? 'running' : 'awaiting_approval';
            db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(newStatus, task.id);
            started.push(task.name);
          }
          pipelineService.recalcPipelineStatus(pipelineId);
        });
        run();
        return { content: [{ type: 'text', text: `[fallback: backend offline] Started ${started.length} task(s): ${started.join(', ')}` }] };
      }
    }
  );

  server.tool(
    'complete_task',
    'Complete a running task and trigger cascade to dependent tasks',
    {
      taskId: z.string().describe('Task ID'),
      output: z.string().default('Task completed.').describe('Task output text'),
    },
    async ({ taskId, output }) => {
      try {
        const result = taskService.completeAndCascade(taskId, output, `${Math.floor(8 + Math.random() * 20)}s`, Math.floor(1500 + Math.random() * 5000));

        // Enqueue cascaded tasks into the worker pool
        for (const cascadedId of result.cascaded) {
          try { resumeTask(cascadedId); } catch { /* best effort */ }
        }

        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Logs Tool ───

  server.tool(
    'get_logs',
    'Get activity logs for a pipeline',
    { pipelineId: z.string().describe('Pipeline ID') },
    async ({ pipelineId }) => {
      try {
        const db = getDb();
        const logs = db.prepare('SELECT * FROM logs WHERE pipeline_id = ? ORDER BY id').all(pipelineId);
        return { content: [{ type: 'text', text: JSON.stringify(logs, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Context Tools ───

  server.tool(
    'get_pipeline_context',
    'Get shared context for a pipeline (key-value store)',
    { pipelineId: z.string().describe('Pipeline ID') },
    async ({ pipelineId }) => {
      try {
        const ctx = contextService.getContext(pipelineId);
        return { content: [{ type: 'text', text: JSON.stringify(ctx, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'set_pipeline_context',
    'Set a key-value pair in pipeline shared context',
    {
      pipelineId: z.string().describe('Pipeline ID'),
      key: z.string().describe('Context key'),
      value: z.string().describe('Context value'),
      setByTaskId: z.string().optional().describe('Task ID that set this value'),
    },
    async ({ pipelineId, key, value, setByTaskId }) => {
      try {
        const result = contextService.setContext(pipelineId, key, value, setByTaskId);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Pipeline Update ───

  server.tool(
    'update_pipeline',
    'Update a pipeline\'s name, description, rules, working directory, enabled agents, or autonomy mode',
    {
      id: z.string().describe('Pipeline ID'),
      name: z.string().optional().describe('New pipeline name'),
      description: z.string().optional().describe('Pipeline description'),
      rules: z.string().optional().describe('Pipeline rules / instructions'),
      workingDir: z.string().trim().min(1).optional().describe('Working directory path'),
      enabledAgents: z.array(z.string()).optional().describe('List of enabled agent IDs'),
      autonomyMode: z.enum(['supervised', 'gates_only', 'autopilot']).optional().describe('Set only when the user asks for a different level of autonomy'),
    },
    async ({ id, ...update }) => {
      try {
        const pipeline = pipelineService.updatePipeline(id, update);
        return { content: [{ type: 'text', text: JSON.stringify(pipeline, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Task Query & Update ───

  server.tool(
    'list_tasks',
    'List all tasks in a pipeline',
    { pipelineId: z.string().describe('Pipeline ID') },
    async ({ pipelineId }) => {
      try {
        const tasks = taskService.listTasks(pipelineId);
        return { content: [{ type: 'text', text: JSON.stringify(tasks, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'get_task',
    'Get a single task by ID with full details',
    { taskId: z.string().describe('Task ID') },
    async ({ taskId }) => {
      try {
        const task = taskService.getTask(taskId);
        return { content: [{ type: 'text', text: JSON.stringify(task, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'update_task',
    'Update a task\'s name, input, model, approval mode, stage, priority, tags, or timeout',
    {
      taskId: z.string().describe('Task ID'),
      name: z.string().optional().describe('Task name'),
      agentId: z.string().optional().describe('Agent ID'),
      model: z.string().describe('Model key (e.g. claude:sonnet, gemini:2.5-pro, codex:gpt-6-sol)').optional(),
      approval: z.enum(['auto', 'manual', 'on_error']).optional(),
      stage: z.number().optional().describe('Stage/run order (0-based)'),
      input: z.string().optional().describe('Input prompt'),
      status: z.enum(['queued', 'running', 'completed', 'failed', 'awaiting_approval', 'blocked', 'skipped']).optional(),
      priority: z.enum(['urgent', 'high', 'medium', 'low']).nullable().optional(),
      timeoutMs: z.number().optional().describe('Timeout in milliseconds'),
      tags: z.array(z.string()).optional().describe('Free-form text tags'),
      interactiveMode: z.boolean().optional().describe('Enable interactive mode for this task'),
      useWorktree: z.boolean().optional().describe('If false, task runs in project dir without worktree isolation'),
      branch: z.string().nullable().optional().describe('Git ref to base worktree on (e.g. "main", "feature/x")'),
      autoRetry: z.boolean().optional().describe('If true, automatically retry on failure with error feedback'),
    },
    async ({ taskId, ...update }) => {
      try {
        const task = taskService.updateTask(taskId, update);
        return { content: [{ type: 'text', text: JSON.stringify(task, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Execution Control ───

  server.tool(
    'pause_pipeline',
    'Pause a running pipeline: abort all running tasks and reset them to queued',
    { pipelineId: z.string().describe('Pipeline ID') },
    async ({ pipelineId }) => {
      try {
        const paused = pausePipeline(pipelineId);
        return { content: [{ type: 'text', text: JSON.stringify({ paused, message: `${paused} task(s) paused` }, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'abort_task',
    'Abort a running task and set it to blocked',
    { taskId: z.string().describe('Task ID') },
    async ({ taskId }) => {
      try {
        const aborted = abortTask(taskId);
        if (!aborted) {
          return { content: [{ type: 'text', text: 'Error: Task not running or not found in pool' }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ aborted: true, taskId }, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'retry_task',
    'Retry a failed/blocked/rejected task, optionally with user guidance',
    {
      taskId: z.string().describe('Task ID'),
      userNote: z.string().optional().describe('Optional guidance or instructions for the retry'),
    },
    async ({ taskId, userNote: followUpPrompt }) => {
      try {
        retryTask(taskId, followUpPrompt);
        return { content: [{ type: 'text', text: JSON.stringify({ retried: true, taskId }, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Interactive Mode Tools ───

  server.tool(
    'list_pending_questions',
    'List pending control requests (questions/tool approvals) across running tasks',
    {
      pipelineId: z.string().optional().describe('Filter by pipeline ID'),
    },
    async ({ pipelineId }) => {
      try {
        const db = getDb();
        let rows;
        if (pipelineId) {
          rows = db.prepare(
            `SELECT cr.*, t.name as task_name FROM control_requests cr
             JOIN tasks t ON cr.task_id = t.id
             WHERE t.pipeline_id = ? AND cr.status = 'pending'
             ORDER BY cr.created_at DESC`
          ).all(pipelineId);
        } else {
          rows = db.prepare(
            `SELECT cr.*, t.name as task_name FROM control_requests cr
             JOIN tasks t ON cr.task_id = t.id
             WHERE cr.status = 'pending'
             ORDER BY cr.created_at DESC`
          ).all();
        }
        return { content: [{ type: 'text', text: JSON.stringify(rows, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'respond_to_question',
    'Respond to a pending control request (allow or deny a tool use, or answer a question)',
    {
      requestId: z.string().describe('The control request ID to respond to'),
      action: z.enum(['allow', 'deny']).describe('Whether to allow or deny the request'),
      message: z.string().optional().describe('Optional message (used for deny reason or answer text)'),
    },
    async ({ requestId, action, message }) => {
      try {
        const db = getDb();

        const cr = db.prepare('SELECT * FROM control_requests WHERE id = ?').get(requestId) as {
          id: string; task_id: string; status: string; input_json: string;
        } | undefined;

        if (!cr) {
          return { content: [{ type: 'text', text: 'Error: Control request not found' }], isError: true };
        }
        if (cr.status !== 'pending') {
          return { content: [{ type: 'text', text: `Error: Already responded (status: ${cr.status})` }], isError: true };
        }

        let responseJson: string;
        if (action === 'allow') {
          const input = JSON.parse(cr.input_json);
          responseJson = buildAllowResponse(requestId, input);
        } else {
          responseJson = buildDenyResponse(requestId, message ?? 'Denied via MCP', true);
        }

        db.prepare(
          "UPDATE control_requests SET status = ?, response_json = ?, responded_at = ? WHERE id = ?"
        ).run(
          action === 'allow' ? 'approved' : 'denied',
          responseJson,
          new Date().toISOString(),
          requestId,
        );

        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, requestId, action }, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── Routine Tools ───
  // A routine is a recurring task template scoped to a pipeline. The server's
  // routine scheduler spawns a fresh task into the pipeline on each schedule fire.

  server.tool(
    'list_routines',
    'List all recurring routines for a pipeline',
    { pipelineId: z.string().describe('Pipeline ID') },
    async ({ pipelineId }) => {
      try {
        const routines = routineService.listRoutines(pipelineId);
        return { content: [{ type: 'text', text: JSON.stringify(routines, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'create_routine',
    'Create a recurring routine that spawns a task into a pipeline on a schedule (hourly/daily/weekly)',
    {
      pipelineId: z.string().describe('Pipeline ID'),
      name: z.string().describe('Routine / task name'),
      agentId: z.string().describe('Agent ID to run the task'),
      model: z.string().default('claude:sonnet').describe('Model key (e.g. claude:sonnet)'),
      approval: z.enum(['auto', 'manual', 'on_error']).default('auto'),
      input: z.string().default('').describe('Task prompt'),
      scheduleKind: z.enum(['hourly', 'daily', 'weekly']).default('daily'),
      scheduleTime: z.string().default('09:00').describe("'HH:MM' (24h, server local time) — used by daily/weekly"),
      scheduleWeekday: z.number().min(0).max(6).default(1).describe('0=Sunday … 6=Saturday — used by weekly'),
      useWorktree: z.boolean().default(true),
      branch: z.string().nullable().default(null),
      priority: z.enum(['urgent', 'high', 'medium', 'low']).nullable().default(null),
      enabled: z.boolean().default(true),
    },
    async ({ pipelineId, ...data }) => {
      try {
        const routine = routineService.createRoutine(pipelineId, { ...data, timeoutMs: null });
        return { content: [{ type: 'text', text: JSON.stringify(routine, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'update_routine',
    'Update a routine (any field, including enabling/disabling or changing the schedule)',
    {
      id: z.string().describe('Routine ID'),
      name: z.string().optional(),
      agentId: z.string().optional(),
      model: z.string().optional(),
      approval: z.enum(['auto', 'manual', 'on_error']).optional(),
      input: z.string().optional(),
      scheduleKind: z.enum(['hourly', 'daily', 'weekly']).optional(),
      scheduleTime: z.string().optional(),
      scheduleWeekday: z.number().min(0).max(6).optional(),
      useWorktree: z.boolean().optional(),
      branch: z.string().nullable().optional(),
      priority: z.enum(['urgent', 'high', 'medium', 'low']).nullable().optional(),
      enabled: z.boolean().optional(),
    },
    async ({ id, ...data }) => {
      try {
        const routine = routineService.updateRoutine(id, data);
        return { content: [{ type: 'text', text: JSON.stringify(routine, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'delete_routine',
    'Delete a routine',
    { id: z.string().describe('Routine ID') },
    async ({ id }) => {
      try {
        const result = routineService.deleteRoutine(id);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  server.tool(
    'run_routine',
    'Trigger a routine immediately (does not advance its recurring schedule)',
    { id: z.string().describe('Routine ID') },
    async ({ id }) => {
      try {
        const routine = routineService.getRoutine(id);
        if (!routine.enabled) {
          return { content: [{ type: 'text', text: 'Error: Routine is disabled — enable it before running' }], isError: true };
        }
        const taskId = triggerRoutine(routine, false);
        if (!taskId) {
          return { content: [{ type: 'text', text: 'Error: Routine could not run (agent missing, or a previous run is still awaiting approval)' }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, taskId }, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    }
  );

  // ─── AgentFlow 2.0 Autonomous Factory & Blackboard Tools ───

  server.tool(
    'get_frozen_spec',
    'Get the latest (frozen or draft) SPEC contract and acceptance criteria for a pipeline',
    { pipelineId: z.string().describe('Pipeline ID') },
    async ({ pipelineId }) => {
      try {
        const contract = getLatestContract(pipelineId);
        return { content: [{ type: 'text', text: JSON.stringify(contract, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'read_blackboard',
    'Read shared factory blackboard entries (contracts, decisions, artifacts, directives)',
    {
      pipelineId: z.string().describe('Pipeline ID'),
      category: z.string().optional().describe('Optional category filter'),
    },
    async ({ pipelineId, category }) => {
      try {
        const entries = listBlackboard(pipelineId, category);
        return { content: [{ type: 'text', text: JSON.stringify(entries, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'post_blackboard',
    'Post or update a structured entry on the shared factory blackboard for parallel agents',
    {
      pipelineId: z.string().describe('Pipeline ID'),
      key: z.string().describe('Unique entry key within category'),
      value: z.string().describe('Structured markdown or JSON value'),
      category: z.string().default('note').describe('Category: contract, decision, artifact, directive, note'),
      taskId: z.string().optional(),
      agentId: z.string().optional(),
    },
    async ({ pipelineId, key, value, category, taskId, agentId }) => {
      try {
        const entry = upsertBlackboardEntry({ pipelineId, key, value, category, taskId, agentId });
        return { content: [{ type: 'text', text: JSON.stringify(entry, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'list_verification_gates',
    'List the verification gates of a pipeline. An empty list means tasks complete unverified',
    {
      pipelineId: z.string().describe('Pipeline ID'),
    },
    async ({ pipelineId }) => {
      try {
        pipelineService.getPipeline(pipelineId);
        return { content: [{ type: 'text', text: JSON.stringify(listPipelineGates(pipelineId), null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'add_verification_gate',
    'Add a check that tasks must pass before they complete. A failed required gate sends the task back to its agent with the error output',
    {
      pipelineId: z.string().describe('Pipeline ID'),
      taskId: z.string().optional().describe('Limit the gate to one task'),
      ...GateFieldsSchema.shape,
    },
    async ({ pipelineId, taskId, ...gate }) => {
      try {
        const pipeline = pipelineService.getPipeline(pipelineId);
        if (taskId && !pipeline.tasks.some((task) => task.id === taskId)) {
          throw new Error(`Task ${taskId} is not in pipeline ${pipelineId}`);
        }
        const created = createVerificationGate({
          ...gate, pipelineId, taskId, sortOrder: listPipelineGates(pipelineId).length,
        });
        return { content: [{ type: 'text', text: JSON.stringify(created, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'detect_verification_gates',
    'Add typecheck, lint, test and build gates found in the project package.json. Existing gates are kept',
    {
      pipelineId: z.string().describe('Pipeline ID'),
    },
    async ({ pipelineId }) => {
      try {
        const added = addDetectedGates(pipelineId, pipelineService.getPipeline(pipelineId).workingDir);
        return { content: [{ type: 'text', text: JSON.stringify({ added, gates: listPipelineGates(pipelineId) }, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'delete_verification_gate',
    'Remove a verification gate',
    {
      gateId: z.string().describe('Gate ID'),
    },
    async ({ gateId }) => {
      try {
        if (!deleteVerificationGate(gateId)) throw new Error('Verification gate not found');
        return { content: [{ type: 'text', text: JSON.stringify({ deleted: true }, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'list_gate_runs',
    'Inspect deterministic verification gate execution history for a task',
    { taskId: z.string().describe('Task ID') },
    async ({ taskId }) => {
      try {
        const runs = listTaskGateRuns(taskId);
        return { content: [{ type: 'text', text: JSON.stringify(runs, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'send_director_directive',
    'Send a mid-flight directive to the pipeline Director (pause, resume, budget, merge, or inject a new aligned task)',
    {
      pipelineId: z.string().describe('Pipeline ID'),
      directive: z.string().describe('Natural language directive'),
      autoStart: z.boolean().default(true),
    },
    async ({ pipelineId, directive, autoStart }) => {
      try {
        // Proxy to running HTTP backend so workerPool, SSE clients, and active tasks stay in sync
        const res = await fetch(`${API_BASE}/factory/${encodeURIComponent(pipelineId)}/directive`, {
          method: 'POST',
          headers: buildInternalApiHeaders(),
          body: JSON.stringify({ directive, autoStart }),
        });
        if (res.ok) {
          const proxied = await res.json();
          return { content: [{ type: 'text', text: JSON.stringify(proxied, null, 2) }] };
        }
        const errBody = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
        return {
          content: [{ type: 'text', text: `Error: ${errBody.error ?? `HTTP ${res.status}`}` }],
          isError: true,
        };
      } catch {
        // Fallback to direct DB handling only if backend HTTP server is not running
        const trimmedLower = directive.trim().toLowerCase();
        if (/^(pause|stop|halt|duraklat|durdur|resume|start|run|continue|devam(?:\s+et)?|baslat|başlat|steer|yönlendir|yonlendir)\b/.test(trimmedLower)) {
          return {
            content: [{
              type: 'text',
              text: 'Error: AgentFlow backend server is offline — start the AgentFlow server to execute live pause/resume/steer directives.',
            }],
            isError: true,
          };
        }
        try {
          const result = handleDirectorDirective(pipelineId, directive, { autoStart: false });
          return { content: [{ type: 'text', text: JSON.stringify({ ...result, offlineFallback: true }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
        }
      }
    },
  );

  // ─── AgentFlow 2.2 Playbooks, Checkpoints & Sandbox Tools ───

  server.tool(
    'list_playbooks',
    'List cross-project episodic memory playbooks injected into matching autonomous tasks',
    { category: z.string().optional().describe('Optional category filter: lesson, style, fix, architecture, security') },
    async ({ category }) => {
      try {
        const items = listPlaybooks({ category });
        return { content: [{ type: 'text', text: JSON.stringify(items, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'record_playbook',
    'Record a reusable cross-project engineering lesson into AgentFlow Playbook Memory',
    {
      title: z.string().describe('Short rule title'),
      category: z.enum(['lesson', 'style', 'fix', 'architecture', 'security']).default('lesson'),
      triggerPattern: z.string().default('*').describe('Comma-separated trigger keywords or * for global'),
      guidance: z.string().describe('Actionable instruction for future agents'),
    },
    async ({ title, category, triggerPattern, guidance }) => {
      try {
        const entry = createPlaybook({ title, category, triggerPattern, guidance });
        return { content: [{ type: 'text', text: JSON.stringify(entry, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'list_task_checkpoints',
    'List immutable git Time-Travel Checkpoints captured for a task',
    { taskId: z.string().describe('Task ID') },
    async ({ taskId }) => {
      try {
        const items = listTaskCheckpoints(taskId);
        return { content: [{ type: 'text', text: JSON.stringify(items, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'fork_task_checkpoint',
    'Fork a new isolated git branch and task from a recorded Time-Travel Checkpoint with a new directive',
    {
      taskId: z.string().describe('Original task ID'),
      checkpointId: z.string().describe('Checkpoint ID to fork from'),
      directive: z.string().describe('New steering instruction for the forked branch'),
    },
    async ({ taskId, checkpointId, directive }) => {
      try {
        const res = forkTaskFromCheckpoint({ taskId, checkpointId, directive });
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'get_sandbox_status',
    'Inspect Ephemeral Docker Sandbox daemon availability and container limits',
    {},
    async () => {
      try {
        const status = await getDockerSandboxStatus();
        return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  // ─── AgentFlow 3.0 Durable Queue, Repo-Map, Dynamic Re-Planner, PR Loop & Evals ───

  server.tool(
    'get_durable_queue_status',
    'Inspect SQLite Durable Execution Queue counts, active worker leases, and stale lease status',
    {},
    async () => {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(getDurableQueueStatus(), null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'get_repo_map',
    'Generate or inspect the live AST/Symbol Repo-Map (.agentflow/REPO_MAP.md) for a factory workspace',
    {
      pipelineId: z.string().describe('Pipeline / Factory ID'),
      writeFile: z.boolean().optional().default(true).describe('Also write .agentflow/REPO_MAP.md into the workspace'),
    },
    async ({ pipelineId, writeFile }) => {
      try {
        const db = getDb();
        const row = db.prepare('SELECT working_dir FROM pipelines WHERE id = ?').get(pipelineId) as { working_dir: string } | undefined;
        if (!row) {
          return { content: [{ type: 'text', text: `Error: Pipeline not found: ${pipelineId}` }], isError: true };
        }
        await ensureRepoMapAstReady();
        const map = generateRepoMap(row.working_dir, { forceRefresh: true, writeFile });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              astMode: map.astMode,
              fileCount: map.fileCount,
              symbolCount: map.symbolCount,
              routeCount: map.routeCount,
              importEdgeCount: map.importEdgeCount,
              gitHead: map.gitHead,
              markdown: map.markdown,
            }, null, 2),
          }],
        };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'trigger_dynamic_replan',
    'Run the AgentFlow 3.0 Dynamic Wave Re-Planner to update remaining queued tasks using live Repo-Map & git activity',
    {
      pipelineId: z.string().describe('Pipeline / Factory ID'),
      completedStage: z.number().int().min(0).default(0).describe('Completed wave/stage index'),
      skipLlm: z.boolean().optional().default(false).describe('Use fast deterministic heuristic sync without calling an LLM'),
    },
    async ({ pipelineId, completedStage, skipLlm }) => {
      try {
        // Proxy through live HTTP server so WorkerPool, replanInFlight lock, and SSE stay in sync
        try {
          const httpRes = await fetch(`${API_BASE}/factory/${encodeURIComponent(pipelineId)}/replan`, {
            method: 'POST',
            headers: buildInternalApiHeaders(),
            body: JSON.stringify({ completedStage, force: true, skipLlm }),
          });
          if (httpRes.ok) {
            const payload = await httpRes.json();
            return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
          }
          const errBody = await httpRes.json().catch(() => ({ error: httpRes.statusText }));
          return { content: [{ type: 'text', text: `Error: ${(errBody as { error?: string }).error ?? `HTTP ${httpRes.status}`}` }], isError: true };
        } catch {
          // Offline fallback when backend server is not running
          const res = await runWaveDynamicReplan({ pipelineId, completedStage, force: true, skipLlm, autoStart: false });
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
        }
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'get_eval_scorecard',
    'Retrieve empirical pass@1 model performance stats, blueprint KPIs, and optionally run the core Eval Harness',
    {
      runSuite: z.boolean().optional().default(false).describe('Run the deterministic core autonomy eval suite before returning the scorecard'),
    },
    async ({ runSuite }) => {
      try {
        if (runSuite) {
          runFactoryEvalSuite('autonomy-v30-core');
        }
        const card = getFactoryEvalScorecard(30);
        return { content: [{ type: 'text', text: JSON.stringify(card, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'sync_pr_feedback',
    'Pull GitHub PR review comments and failing CI checks via gh CLI and spawn a fixer task on the PR branch',
    {
      pipelineId: z.string().describe('Pipeline / Factory ID'),
      autoStart: z.boolean().optional().default(false).describe('Automatically enqueue the spawned fixer task'),
    },
    async ({ pipelineId, autoStart }) => {
      try {
        // Proxy through live HTTP server so spawned fixer tasks execute on the live WorkerPool
        try {
          const httpRes = await fetch(`${API_BASE}/factory/${encodeURIComponent(pipelineId)}/sync-pr-feedback`, {
            method: 'POST',
            headers: buildInternalApiHeaders(),
            body: JSON.stringify({ autoStart }),
          });
          if (httpRes.ok) {
            const payload = await httpRes.json();
            return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
          }
          const errBody = await httpRes.json().catch(() => ({ error: httpRes.statusText }));
          return { content: [{ type: 'text', text: `Error: ${(errBody as { error?: string }).error ?? `HTTP ${httpRes.status}`}` }], isError: true };
        } catch {
          // Offline fallback when backend server is not running (never spawn background workers in stdio)
          const res = await syncPrFeedbackViaGh(pipelineId, { autoStart: false });
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
        }
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  // The server watches the PR and starts fix tasks, so these need it running.
  const callDeliveryApi = async (pipelineId: string, path: 'deliver' | 'delivery' | 'deployments', method = 'GET', body?: unknown) => {
    try {
      const res = await fetch(`${API_BASE}/factory/${encodeURIComponent(pipelineId)}/${path}`, {
        method,
        headers: buildInternalApiHeaders(),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const payload = await res.json() as { error?: string } | null;
      return res.ok
        ? { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] }
        : { content: [{ type: 'text' as const, text: `Error: ${payload?.error ?? `HTTP ${res.status}`}` }], isError: true };
    } catch (err) {
      return { content: [{ type: 'text' as const, text: `Error: AgentFlow server is not reachable: ${(err as Error).message}` }], isError: true };
    }
  };
  const followUpDescription = 'After the PR opens: none, fix (start fix tasks for failed CI, conflicts and requested changes), or merge (fix, then merge once every CI check has passed)';

  server.tool(
    'deliver_pull_request',
    'Push the integration branch and open its GitHub PR, or update the open one. Can also fix CI failures and merge the PR when CI passes',
    {
      pipelineId: z.string().describe('Pipeline / Factory ID'),
      title: z.string().max(300).optional(),
      body: z.string().max(50_000).optional(),
      draft: z.boolean().optional(),
      includeVideo: z.boolean().optional().describe('Record a test video and link it in the PR'),
      followUp: z.enum(['none', 'fix', 'merge']).optional().describe(followUpDescription),
    },
    ({ pipelineId, ...options }) => callDeliveryApi(pipelineId, 'deliver', 'POST', options),
  );

  server.tool(
    'get_delivery',
    'Get the delivery PR of a pipeline and what AgentFlow is doing with it',
    { pipelineId: z.string().describe('Pipeline / Factory ID') },
    ({ pipelineId }) => callDeliveryApi(pipelineId, 'delivery'),
  );

  server.tool(
    'set_delivery_follow_up',
    'Change what AgentFlow does with the open delivery PR of a pipeline',
    {
      pipelineId: z.string().describe('Pipeline / Factory ID'),
      followUp: z.enum(['none', 'fix', 'merge']).describe(followUpDescription),
    },
    ({ pipelineId, followUp }) => callDeliveryApi(pipelineId, 'delivery', 'PUT', { followUp }),
  );

  // Reading only: deploying, and what a deployment runs, stay with the user in the app.
  server.tool(
    'list_deployments',
    'List the latest deployments of a pipeline with their result, output and deploy settings',
    { pipelineId: z.string().describe('Pipeline / Factory ID') },
    ({ pipelineId }) => callDeliveryApi(pipelineId, 'deployments'),
  );

  server.tool(
    'steer_task',
    'Interrupt an active task cleanly mid-run and resume it on its existing worktree with a new steering directive',
    {
      taskId: z.string().describe('Task ID to steer'),
      directive: z.string().min(1).describe('New high-priority steering instruction for the agent'),
    },
    async ({ taskId, directive }) => {
      try {
        try {
          const httpRes = await fetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/steer`, {
            method: 'POST',
            headers: buildInternalApiHeaders(),
            body: JSON.stringify({ directive }),
          });
          if (httpRes.ok) {
            return { content: [{ type: 'text', text: JSON.stringify(await httpRes.json(), null, 2) }] };
          }
          const errBody = await httpRes.json().catch(() => ({ error: httpRes.statusText }));
          return { content: [{ type: 'text', text: `Error: ${(errBody as { error?: string }).error ?? `HTTP ${httpRes.status}`}` }], isError: true };
        } catch {
          return {
            content: [{
              type: 'text',
              text: 'Error: AgentFlow backend server is unreachable — live mid-run steering requires the running backend worker pool.',
            }],
            isError: true,
          };
        }
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  server.tool(
    'provision_github_repo',
    'Create a GitHub repository via gh CLI, ensure .github/workflows/ci.yml exists, and push the initial factory branch',
    {
      pipelineId: z.string().describe('Pipeline / Factory ID'),
      repoName: z.string().optional().describe('Optional repository name (defaults to workspace folder name)'),
      visibility: z.enum(['private', 'public']).optional().default('private').describe('Repository visibility'),
      pushInitial: z.boolean().optional().default(true).describe('Push initial branch immediately'),
    },
    async ({ pipelineId, repoName, visibility, pushInitial }) => {
      try {
        const res = await provisionGitHubRepository(pipelineId, { repoName, visibility, ensureCi: true, pushInitial });
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
      }
    },
  );

  return server;
}
