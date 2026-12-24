import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { getDb } from '../db/connection.js';
import {
  fetchLoopbackSafely,
  runBrowserQaGate,
  type BrowserQaOutcome,
} from './browser-qa-runner.js';
import { parseInteractiveE2eFlows } from './e2e-flow-runner.js';

const activeEphemeralPids = new Set<number>();

const STRIPPED_E2E_ENV_KEYS = new Set([
  'AGENTFLOW_API_TOKEN',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CODEX_API_KEY',
  'ANTIGRAVITY_API_KEY',
  'TELEGRAM_BOT_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_WEBHOOK_URL',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);

function buildSanitizedEphemeralEnv(port: number): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (STRIPPED_E2E_ENV_KEYS.has(k) || /^AGENTFLOW_.*(TOKEN|SECRET|KEY)$/i.test(k)) {
      continue;
    }
    sanitized[k] = v;
  }
  sanitized.PORT = String(port);
  sanitized.HOST = '127.0.0.1';
  sanitized.CI = 'true';
  sanitized.NODE_ENV = process.env.NODE_ENV ?? 'development';
  return sanitized;
}

export interface SpecE2ePlan {
  routes: string[];
  expectedTerms: string[];
}

export interface EphemeralServerPlan {
  command: string;
  args: string[];
  label: string;
}

/** Allocate a guaranteed-free ephemeral TCP port on 127.0.0.1 */
export function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

/** Detect how to boot an ephemeral loopback web/preview server from a worktree's package.json */
export function detectEphemeralServerCommand(
  workingDir: string,
  port: number,
): EphemeralServerPlan | null {
  const pkgPath = join(workingDir, 'package.json');
  if (!existsSync(pkgPath)) return null;

  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
      scripts?: Record<string, unknown>;
    };
    const scripts = pkg.scripts ?? {};

    const pickScript = (key: string): string | null =>
      typeof scripts[key] === 'string' && (scripts[key] as string).trim().length > 0
        ? (scripts[key] as string).trim()
        : null;

    // Prefer preview -> start -> dev for deterministic E2E QA
    const chosenKey = pickScript('preview')
      ? 'preview'
      : pickScript('start')
        ? 'start'
        : pickScript('dev')
          ? 'dev'
          : null;

    if (!chosenKey) return null;
    const rawCmd = pickScript(chosenKey)!;

    // Vite / Next / Astro accept `-- --port <port> --host 127.0.0.1`
    const supportsViteFlags = /\b(vite|astro)\b/i.test(rawCmd);
    const supportsNextFlags = /\bnext\s+(dev|start)\b/i.test(rawCmd);

    if (supportsViteFlags) {
      return {
        command: 'npm',
        args: ['run', chosenKey, '--', '--port', String(port), '--host', '127.0.0.1', '--strictPort'],
        label: `npm run ${chosenKey} (vite:${port})`,
      };
    }
    if (supportsNextFlags) {
      return {
        command: 'npm',
        args: ['run', chosenKey, '--', '-p', String(port), '-H', '127.0.0.1'],
        label: `npm run ${chosenKey} (next:${port})`,
      };
    }

    return {
      command: 'npm',
      args: ['run', chosenKey],
      label: `npm run ${chosenKey} (PORT=${port})`,
    };
  } catch {
    return null;
  }
}

/**
 * Extract verifiable loopback routes and key assertions from a factory's `SPEC.md`
 * and acceptance criteria so Worktree E2E QA verifies actual product behavior.
 */
export function extractSpecE2ePlan(
  specMarkdown: string,
  acceptanceCriteria: string[] = [],
  explicitRoute?: string,
): SpecE2ePlan {
  const routes = new Set<string>();
  if (explicitRoute && explicitRoute.startsWith('/')) {
    routes.add(explicitRoute.trim());
  } else {
    routes.add('/');
  }

  const combined = [specMarkdown, ...acceptanceCriteria].join('\n');

  // Extract explicit UI routes mentioned in SPEC (e.g. `/settings`, `/dashboard`, `/login`)
  const routeRe = /(?:^|[\s(`'"])(\/[a-z][a-z0-9/_-]{1,32})(?=$|[\s)`'",.:;])/gi;
  let match: RegExpExecArray | null;
  while ((match = routeRe.exec(combined)) !== null) {
    const candidate = match[1]!;
    if (
      candidate.startsWith('/api/')
      || candidate.startsWith('/src/')
      || candidate.startsWith('/server/')
      || candidate.startsWith('/node_modules/')
      || candidate.includes('.')
    ) {
      continue;
    }
    routes.add(candidate);
    if (routes.size >= 4) break;
  }

  // Extract quoted expected headings/labels from acceptance criteria (e.g. `shows "Dashboard"`)
  const expectedTerms: string[] = [];
  for (const item of acceptanceCriteria) {
    const quoted = item.match(/["']([A-Za-z0-9 _-]{3,40})["']/g);
    if (quoted) {
      for (const q of quoted) {
        const clean = q.slice(1, -1).trim();
        if (clean.length >= 3 && expectedTerms.length < 5) {
          expectedTerms.push(clean);
        }
      }
    }
  }

  return {
    routes: Array.from(routes).slice(0, 4),
    expectedTerms,
  };
}

function killEphemeralProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  activeEphemeralPids.delete(pid);
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { timeout: 5_000 }, () => { /* ignore */ });
    } catch {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch { /* process already exited */ }

  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch { /* ignore */ }
  }, 1500).unref();
}

/** Terminate all active ephemeral worktree E2E servers during graceful process shutdown */
export function stopAllWorktreeE2eServers(): void {
  for (const pid of Array.from(activeEphemeralPids)) {
    killEphemeralProcessGroup(pid);
  }
}

async function waitForLoopbackServer(
  url: string,
  startupTimeoutMs: number,
  getAbortReason?: () => string | null,
): Promise<{ ready: boolean; abortReason?: string }> {
  const deadline = Date.now() + Math.max(2_000, startupTimeoutMs);
  while (Date.now() < deadline) {
    const aborted = getAbortReason?.();
    if (aborted) return { ready: false, abortReason: aborted };
    try {
      const { response } = await fetchLoopbackSafely(url, 1500);
      if (response.status >= 200 && response.status < 500) {
        return { ready: true };
      }
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return { ready: false, abortReason: getAbortReason?.() ?? undefined };
}

/**
 * Check whether a `browser_qa` gate's command requests automatic worktree-isolated E2E QA
 * (`"auto"`, empty string, or a relative route like `"/dashboard"`).
 */
export function isAutoWorktreeQaSpec(command: string): boolean {
  const trimmed = command.trim();
  return trimmed === '' || trimmed.toLowerCase() === 'auto' || trimmed.startsWith('/');
}

/**
 * AgentFlow 3.0 Worktree-Isolated Ephemeral E2E QA Runner:
 *  1. Allocates a free loopback port and boots the app server inside the task's isolated worktree
 *  2. Extracts routes & acceptance checks from the pipeline's `SPEC.md` contract
 *  3. Runs `runBrowserQaGate` against each target route, capturing visual PNG artifacts
 *  4. Guarantees clean process-group teardown in `finally`
 */
export async function runWorktreeE2eQa(options: {
  pipelineId: string;
  workingDir: string;
  commandSpec: string;
  timeoutMs: number;
  customServerPlan?: EphemeralServerPlan;
  artifactDir?: string;
  /** Record the user flow and a tour of the checked routes as one video in `artifactDir`. */
  recordVideo?: boolean;
}): Promise<BrowserQaOutcome> {
  const start = Date.now();
  const port = await allocateFreeLoopbackPort();
  const serverPlan = options.customServerPlan ?? detectEphemeralServerCommand(options.workingDir, port);

  if (!serverPlan) {
    return {
      status: 'failed',
      exitCode: 1,
      stdout: '',
      stderr: `Worktree E2E QA could not detect a preview/start/dev script in ${options.workingDir}/package.json`,
      durationMs: Date.now() - start,
    };
  }

  // Pull pipeline SPEC.md + acceptance criteria if present
  let specMarkdown = '';
  let acceptanceCriteria: string[] = [];
  try {
    const db = getDb();
    const ctr = db
      .prepare('SELECT spec_markdown, acceptance_json FROM pipeline_contracts WHERE pipeline_id = ? ORDER BY version DESC LIMIT 1')
      .get(options.pipelineId) as { spec_markdown: string; acceptance_json: string } | undefined;
    if (ctr) {
      specMarkdown = ctr.spec_markdown ?? '';
      const parsed = JSON.parse(ctr.acceptance_json || '[]') as unknown;
      if (Array.isArray(parsed)) {
        acceptanceCriteria = parsed.filter((c): c is string => typeof c === 'string');
      }
    }
  } catch { /* ignore */ }

  const explicitRoute = options.commandSpec.trim().startsWith('/') ? options.commandSpec.trim() : undefined;
  const plan = extractSpecE2ePlan(specMarkdown, acceptanceCriteria, explicitRoute);
  const interactiveFlowSteps = parseInteractiveE2eFlows(specMarkdown, acceptanceCriteria);
  const baseUrl = `http://127.0.0.1:${port}`;

  let serverStderr = '';
  let spawnFailure: string | null = null;
  let earlyExitReason: string | null = null;

  // Use stdio stdout='ignore' so verbose dev servers (>64KB stdout) never fill the OS pipe buffer and deadlock
  const proc = spawn(serverPlan.command, serverPlan.args, {
    cwd: options.workingDir,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'ignore', 'pipe'],
    env: buildSanitizedEphemeralEnv(port),
  });
  if (proc.pid) activeEphemeralPids.add(proc.pid);
  proc.stdin.end();
  proc.on('error', (err) => {
    spawnFailure = `Failed to spawn ephemeral server (${serverPlan.label}): ${err.message}`;
    if (proc.pid) activeEphemeralPids.delete(proc.pid);
  });
  proc.on('exit', (code, signal) => {
    earlyExitReason = `Ephemeral server (${serverPlan.label}) exited prematurely (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
    if (proc.pid) activeEphemeralPids.delete(proc.pid);
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    if (serverStderr.length < 4096) serverStderr += chunk.toString('utf-8');
  });

  try {
    const startupBudget = Math.min(20_000, Math.max(6_000, Math.floor(options.timeoutMs * 0.6)));
    const waitRes = await waitForLoopbackServer(
      `${baseUrl}${plan.routes[0] ?? '/'}`,
      startupBudget,
      () => spawnFailure ?? earlyExitReason,
    );
    if (!waitRes.ready) {
      return {
        status: 'failed',
        exitCode: 1,
        stdout: '',
        stderr: `${waitRes.abortReason ?? `Ephemeral worktree server (${serverPlan.label}) did not become ready on ${baseUrl} within ${startupBudget}ms.`}\n${serverStderr.slice(0, 800)}`.trim(),
        durationMs: Date.now() - start,
      };
    }

    const perRouteTimeout = Math.max(5_000, Math.floor((options.timeoutMs - (Date.now() - start)) / Math.max(1, plan.routes.length)));
    const routeLogs: string[] = [];
    const routeErrors: string[] = [];
    const matchedTermsAcrossRoutes = new Set<string>();
    let allHttpRoutesAreSpaShell = true;
    let sawPlaywrightRun = false;
    let primaryScreenshotPath: string | undefined;
    let combinedMeta: Record<string, unknown> = {
      ephemeralPort: port,
      serverCommand: serverPlan.label,
      routesChecked: plan.routes,
      expectedTerms: plan.expectedTerms,
      interactiveStepsCount: interactiveFlowSteps.length,
    };

    for (let idx = 0; idx < plan.routes.length; idx++) {
      const route = plan.routes[idx]!;
      const targetUrl = `${baseUrl}${route}`;
      const res = await runBrowserQaGate({
        urlSpec: targetUrl,
        pipelineId: options.pipelineId,
        timeoutMs: perRouteTimeout,
        expectedTerms: plan.expectedTerms,
        requireExpectedTerms: false,
        // Run interactive user journey once on the initial entry route
        flowSteps: idx === 0 && interactiveFlowSteps.length > 0 ? interactiveFlowSteps : undefined,
        artifactDir: options.artifactDir,
        ...(options.recordVideo && idx === 0
          ? { recordVideo: true, tourUrls: plan.routes.slice(1).map((r) => `${baseUrl}${r}`) }
          : {}),
      });

      const routeMatched = Array.isArray(res.meta?.matchedTerms)
        ? res.meta.matchedTerms.filter((t): t is string => typeof t === 'string')
        : [];
      for (const t of routeMatched) matchedTermsAcrossRoutes.add(t);

      if (res.meta?.mode === 'playwright') {
        sawPlaywrightRun = true;
        allHttpRoutesAreSpaShell = false;
      } else if (res.meta?.isClientSpaShell !== true) {
        allHttpRoutesAreSpaShell = false;
      }

      if (res.screenshotPath && !primaryScreenshotPath) {
        primaryScreenshotPath = res.screenshotPath;
      }
      if (res.status === 'passed') {
        routeLogs.push(`[PASS] ${route}: ${res.stdout}`);
      } else {
        routeErrors.push(`[FAIL] ${route}: ${res.stderr || res.stdout}`);
        if (res.screenshotPath) {
          primaryScreenshotPath = res.screenshotPath; // Prefer failing screenshot for Vision Self-Heal!
        }
      }
      if (res.meta) {
        combinedMeta = { ...combinedMeta, lastRouteMeta: res.meta };
      }
    }

    // Verify SPEC acceptance terms appeared across at least one checked route.
    // In HTTP fallback mode (no Playwright), skip strict text assertions for bare client-rendered
    // SPA mount shells (<div id="root"></div><script ...>) so CSR SPAs don't false-fail.
    // Words that belong to a flow step ("Email", the typed value, a result shown after a click) are
    // checked by the flow itself, and often are not visible text when a route first loads.
    const flowTerms = new Set(
      sawPlaywrightRun ? interactiveFlowSteps.flatMap((step) => [step.target, step.value?.trim()]) : [],
    );
    const missingSpecTerms = plan.expectedTerms
      .filter((term) => !matchedTermsAcrossRoutes.has(term) && !flowTerms.has(term));
    if (plan.expectedTerms.length > 0 && missingSpecTerms.length > 0) {
      const isBareClientSpaFallback = !sawPlaywrightRun && matchedTermsAcrossRoutes.size === 0 && allHttpRoutesAreSpaShell;
      if (isBareClientSpaFallback) {
        routeLogs.push(
          `[INFO] Skipped SPEC text assertions in HTTP fallback for client-rendered SPA shell; install 'playwright' for full DOM verification.`,
        );
      } else {
        routeErrors.push(
          `[FAIL] SPEC acceptance assertions missing across [${plan.routes.join(', ')}]: ${missingSpecTerms.map((t) => `"${t}"`).join(', ')}`,
        );
      }
    }

    combinedMeta = {
      ...combinedMeta,
      matchedTerms: Array.from(matchedTermsAcrossRoutes),
      missingTerms: missingSpecTerms,
    };

    return {
      status: routeErrors.length === 0 ? 'passed' : 'failed',
      exitCode: routeErrors.length === 0 ? 0 : 1,
      stdout: `Worktree E2E QA (${serverPlan.label})\n${routeLogs.join('\n')}`.trim(),
      stderr: routeErrors.join('\n\n'),
      durationMs: Date.now() - start,
      screenshotPath: primaryScreenshotPath,
      meta: combinedMeta,
    };
  } finally {
    killEphemeralProcessGroup(proc.pid);
  }
}
