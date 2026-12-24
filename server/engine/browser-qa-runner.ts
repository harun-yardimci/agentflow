import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import {
  executeInteractiveFlowOnPage,
  type E2eFlowStep,
  type InteractiveLocatorLike,
} from './e2e-flow-runner.js';

export interface PlaywrightStatus {
  installed: boolean;
  installCommand: string;
  note: string;
}

export interface GateArtifactRecord {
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

export interface BrowserQaOutcome {
  status: 'passed' | 'failed' | 'timeout';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  screenshotPath?: string;
  meta?: Record<string, unknown>;
}

interface ArtifactRow {
  id: string;
  gate_run_id: string;
  pipeline_id: string;
  task_id: string;
  kind: string;
  file_path: string;
  mime_type: string;
  meta_json: string;
  created_at: string;
}

const VIDEO_SLOW_MO_MS = 350;
const VIDEO_HOLD_MS = 1_500;
export const VIDEO_FILE_NAME = 'test-video.webm';

const LOCAL_QA_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function getGateArtifactsBaseDir(): string {
  return resolve(process.cwd(), 'data', 'gate-artifacts');
}

function toArtifact(row: ArtifactRow): GateArtifactRecord {
  let meta: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.meta_json) as unknown;
    if (parsed && typeof parsed === 'object') {
      meta = parsed as Record<string, unknown>;
    }
  } catch { /* ignore */ }

  return {
    id: row.id,
    gateRunId: row.gate_run_id,
    pipelineId: row.pipeline_id,
    taskId: row.task_id,
    kind: (row.kind as GateArtifactRecord['kind']) || 'screenshot',
    filePath: row.file_path,
    mimeType: row.mime_type || 'image/png',
    meta,
    createdAt: row.created_at,
  };
}

export function saveGateArtifact(input: {
  gateRunId: string;
  pipelineId: string;
  taskId: string;
  kind: 'screenshot' | 'console_log' | 'network_log';
  filePath: string;
  mimeType?: string;
  meta?: Record<string, unknown>;
}): GateArtifactRecord {
  const db = getDb();
  const id = `gart_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO gate_artifacts (
      id, gate_run_id, pipeline_id, task_id, kind, file_path, mime_type, meta_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.gateRunId,
    input.pipelineId,
    input.taskId,
    input.kind,
    input.filePath,
    input.mimeType ?? 'image/png',
    JSON.stringify(input.meta ?? {}),
    now,
  );

  const row = db.prepare('SELECT * FROM gate_artifacts WHERE id = ?').get(id) as ArtifactRow;
  return toArtifact(row);
}

export function listTaskGateArtifacts(taskId: string): GateArtifactRecord[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM gate_artifacts WHERE task_id = ? ORDER BY created_at DESC LIMIT 30')
    .all(taskId) as ArtifactRow[];
  return rows.map(toArtifact);
}

export function getGateArtifactFile(artifactId: string): { filePath: string; mimeType: string } {
  const db = getDb();
  const row = db.prepare('SELECT * FROM gate_artifacts WHERE id = ?').get(artifactId) as ArtifactRow | undefined;
  if (!row) throw new AppError(404, 'Gate artifact not found');

  const baseDir = getGateArtifactsBaseDir();
  const resolved = resolve(row.file_path);
  if (resolved !== baseDir && !resolved.startsWith(baseDir + sep)) {
    throw new AppError(403, 'Blocked artifact path outside gate-artifacts storage');
  }
  if (!existsSync(resolved)) {
    throw new AppError(404, 'Artifact file no longer exists on disk');
  }

  return { filePath: resolved, mimeType: row.mime_type || 'application/octet-stream' };
}

export function cleanupTaskGateArtifacts(taskId: string): void {
  const db = getDb();
  const baseDir = getGateArtifactsBaseDir();
  const rows = db
    .prepare('SELECT file_path FROM gate_artifacts WHERE task_id = ?')
    .all(taskId) as Array<{ file_path: string }>;
  for (const row of rows) {
    try {
      const resolved = resolve(row.file_path);
      if (resolved.startsWith(baseDir + sep) && existsSync(resolved)) {
        rmSync(resolved, { force: true });
      }
    } catch { /* non-fatal */ }
  }
}

export function cleanupPipelineGateArtifacts(pipelineId: string): void {
  const baseDir = getGateArtifactsBaseDir();
  const safeSub = pipelineId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = resolve(baseDir, safeSub);
  if (dir.startsWith(baseDir + sep) && existsSync(dir)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* non-fatal */ }
  }
}

interface PlaywrightRouteLike {
  request: () => { url: () => string; isNavigationRequest?: () => boolean; headers?: () => Record<string, string> };
  continue: () => Promise<void>;
  abort: (reason?: string) => Promise<void>;
  fulfill?: (opts: { status?: number; headers?: Record<string, string>; body?: string | Buffer }) => Promise<void>;
  fetch?: (opts?: { maxRedirects?: number }) => Promise<{
    status: () => number;
    headers: () => Record<string, string>;
    body: () => Promise<Buffer>;
  }>;
}

interface PlaywrightBrowserLike {
  newPage: (opts?: {
    viewport?: { width: number; height: number };
    recordVideo?: { dir: string; size?: { width: number; height: number } };
  }) => Promise<PlaywrightPageLike>;
  close: () => Promise<void>;
}

interface PlaywrightPageLike {
  on: (event: string, listener: (arg: unknown) => void) => void;
  route: (url: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void) => Promise<void>;
  goto: (url: string, opts?: { waitUntil?: string; timeout?: number }) => Promise<{ status: () => number } | null>;
  url?: () => string;
  title: () => Promise<string>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<Buffer>;
  locator?: (selector: string) => InteractiveLocatorLike;
  getByLabel?: (text: string, opts?: { exact?: boolean }) => InteractiveLocatorLike;
  getByPlaceholder?: (text: string, opts?: { exact?: boolean }) => InteractiveLocatorLike;
  getByRole?: (role: string, opts?: { name?: string | RegExp }) => InteractiveLocatorLike;
  getByText?: (text: string, opts?: { exact?: boolean }) => InteractiveLocatorLike;
  waitForTimeout?: (ms: number) => Promise<void>;
  close?: () => Promise<void>;
  video?: () => { path: () => Promise<string> } | null;
}

export function isLoopbackUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:') return true;
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_QA_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Fetch a local URL while manually validating every HTTP redirect hop stays on loopback.
 */
export async function fetchLoopbackSafely(
  initialUrl: string,
  timeoutMs: number,
  maxRedirects = 3,
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const parsed = new URL(currentUrl);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !LOCAL_QA_HOSTS.has(parsed.hostname)) {
      throw new Error(`Blocked non-loopback redirect target: "${parsed.hostname}"`);
    }
    const res = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        return { response: res, finalUrl: currentUrl };
      }
      const nextUrl = new URL(location, currentUrl);
      if ((nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') || !LOCAL_QA_HOSTS.has(nextUrl.hostname)) {
        throw new Error(`Blocked non-loopback redirect to "${nextUrl.hostname}"`);
      }
      currentUrl = nextUrl.toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error(`Exceeded maximum redirect hops (${maxRedirects}) for ${initialUrl}`);
}

interface PlaywrightModuleLike {
  chromium?: {
    launch: (opts?: { headless?: boolean; slowMo?: number }) => Promise<PlaywrightBrowserLike>;
    executablePath?: () => string;
  };
}

let cachedPlaywright: PlaywrightModuleLike | null = null;
let lastPlaywrightMissAt = 0;
const PLAYWRIGHT_MISS_TTL_MS = 10_000;

function hasPlaywrightChromiumBinary(mod: PlaywrightModuleLike): boolean {
  if (!mod.chromium?.launch) return false;
  if (typeof mod.chromium.executablePath === 'function') {
    try {
      const execPath = mod.chromium.executablePath();
      if (execPath && !existsSync(execPath)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function tryLoadPlaywright(forceRefresh = false): Promise<PlaywrightModuleLike | null> {
  if (cachedPlaywright) {
    if (hasPlaywrightChromiumBinary(cachedPlaywright)) {
      return cachedPlaywright;
    }
    cachedPlaywright = null;
  }
  if (!forceRefresh && Date.now() - lastPlaywrightMissAt < PLAYWRIGHT_MISS_TTL_MS) {
    return null;
  }
  try {
    const modName = 'playwright';
    const mod = (await import(modName)) as PlaywrightModuleLike;
    if (hasPlaywrightChromiumBinary(mod)) {
      cachedPlaywright = mod;
      return mod;
    }
  } catch {
    // Playwright optional dependency not installed
  }
  lastPlaywrightMissAt = Date.now();
  return null;
}

/** Report whether optional Playwright Chromium runtime is available for full interactive Browser QA */
export async function getPlaywrightStatus(): Promise<PlaywrightStatus> {
  const pw = await tryLoadPlaywright(true);
  return {
    installed: Boolean(pw?.chromium),
    installCommand: 'npm i -D playwright && npx playwright install chromium',
    note: pw?.chromium
      ? 'Playwright headless Chromium ready — full interactive E2E flows & Vision Self-Heal screenshots enabled.'
      : 'Playwright Chromium binary not ready — Browser QA uses HTTP/HTML fallback. Install Playwright & Chromium for interactive click/fill flows & screenshots.',
  };
}

/**
 * Browser-in-the-Loop QA Gate (`browser_qa`):
 * - Strictly enforces localhost/127.0.0.1 target URLs (anti-SSRF).
 * - When Playwright is installed, boots headless Chromium (1280x800), checks console errors,
 *   uncaught page errors, HTTP >=400 responses, blank-screen detection, executes interactive
 *   E2E user flows when provided, and saves a visual screenshot artifact.
 * - When Playwright is not installed, gracefully verifies DOM/HTML integrity over HTTP with
 *   clear diagnostic output so the pipeline never crashes on missing optional browsers.
 */
export async function runBrowserQaGate(options: {
  urlSpec: string;
  pipelineId: string;
  timeoutMs: number;
  expectedTerms?: string[];
  requireExpectedTerms?: boolean;
  flowSteps?: E2eFlowStep[];
  /** Where to write the screenshot and video. Defaults to the pipeline's artifact directory. */
  artifactDir?: string;
  /** Record the page to `VIDEO_FILE_NAME` in `artifactDir`, then show `tourUrls` in the same video. */
  recordVideo?: boolean;
  tourUrls?: string[];
}): Promise<BrowserQaOutcome> {
  const start = Date.now();
  const trimmed = options.urlSpec.trim();

  if (!trimmed) {
    return {
      status: 'failed',
      exitCode: 1,
      stdout: '',
      stderr: 'browser_qa gate requires a local URL (e.g. http://localhost:4170/)',
      durationMs: Date.now() - start,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      status: 'failed',
      exitCode: 1,
      stdout: '',
      stderr: `Invalid browser_qa URL: "${trimmed}"`,
      durationMs: Date.now() - start,
    };
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !LOCAL_QA_HOSTS.has(parsed.hostname)) {
    return {
      status: 'failed',
      exitCode: 1,
      stdout: '',
      stderr: `Blocked non-loopback browser_qa target: "${parsed.hostname}" (only localhost/127.0.0.1 allowed)`,
      durationMs: Date.now() - start,
    };
  }

  const pw = await tryLoadPlaywright();
  if (pw?.chromium) {
    let browser: PlaywrightBrowserLike | null = null;
    let page: PlaywrightPageLike | null = null;
    const outDir = options.artifactDir
      ?? join(getGateArtifactsBaseDir(), options.pipelineId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    const viewport = { width: 1280, height: 800 };
    try {
      // Slowed down while recording, or a whole flow flashes by in under a second.
      browser = await pw.chromium.launch({ headless: true, slowMo: options.recordVideo ? VIDEO_SLOW_MO_MS : 0 });
      page = await browser.newPage({
        viewport,
        ...(options.recordVideo ? { recordVideo: { dir: outDir, size: viewport } } : {}),
      });

      // Enforce loopback-only network access for redirects and subresources inside Playwright:
      //  - Non-loopback subresources (CDN fonts/analytics) receive 204 so they don't pollute console errors
      //  - Loopback responses with 3xx Location headers pointing off-loopback are blocked (anti-SSRF)
      let ssrfBlockedTarget: string | null = null;
      await page.route('**/*', async (route) => {
        const req = route.request();
        const reqUrl = req.url();
        if (!isLoopbackUrl(reqUrl)) {
          if (req.isNavigationRequest?.()) {
            ssrfBlockedTarget = reqUrl;
            await route.abort('blockedbyclient');
          } else if (route.fulfill) {
            await route.fulfill({ status: 204, body: '' });
          } else {
            await route.abort('blockedbyclient');
          }
          return;
        }

        const reqAccept = (req.headers?.()?.accept ?? '').toLowerCase();
        if (reqAccept.includes('text/event-stream')) {
          await route.continue();
          return;
        }

        if (route.fetch && route.fulfill && /^https?:/i.test(reqUrl)) {
          try {
            const fetched = await route.fetch({ maxRedirects: 0 });
            const st = fetched.status();
            const headers = fetched.headers();
            if (st >= 300 && st < 400) {
              const loc = headers['location'] ?? headers['Location'];
              if (loc) {
                const target = new URL(loc, reqUrl).toString();
                if (!isLoopbackUrl(target)) {
                  ssrfBlockedTarget = target;
                  await route.abort('blockedbyclient');
                  return;
                }
              }
            }
            const contentType = (headers['content-type'] ?? headers['Content-Type'] ?? '').toLowerCase();
            if (contentType.includes('text/event-stream')) {
              await route.continue();
              return;
            }
            const body = await fetched.body();
            await route.fulfill({ status: st, headers, body });
            return;
          } catch {
            // Fall through to standard continue if route.fetch isn't applicable (e.g. websocket/special scheme)
          }
        }
        await route.continue();
      });

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const failedRequests: string[] = [];

      page.on('console', (msg: unknown) => {
        const rec = msg as { type?: () => string; text?: () => string };
        if (rec.type?.() === 'error') {
          const text = (rec.text?.() ?? 'console.error').slice(0, 240);
          if (!text.includes('ERR_BLOCKED_BY_CLIENT')) {
            consoleErrors.push(text);
          }
        }
      });
      page.on('pageerror', (err: unknown) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });
      page.on('response', (res: unknown) => {
        const rec = res as { status?: () => number; url?: () => string };
        const st = rec.status?.() ?? 200;
        if (st >= 400) {
          failedRequests.push(`${st} ${rec.url?.() ?? ''}`);
        }
      });

      const response = await page.goto(parsed.toString(), {
        waitUntil: 'networkidle',
        timeout: Math.max(3_000, Math.min(options.timeoutMs, 25_000)),
      });

      const finalPageUrl = page.url?.() ?? parsed.toString();
      if (ssrfBlockedTarget || !isLoopbackUrl(finalPageUrl)) {
        return {
          status: 'failed',
          exitCode: 1,
          stdout: '',
          stderr: `Blocked non-loopback navigation/redirect during Browser QA: "${ssrfBlockedTarget ?? finalPageUrl}"`,
          durationMs: Date.now() - start,
        };
      }

      const httpStatus = response?.status() ?? 0;
      const title = await page.title().catch(() => '');
      const domCheck = await page.evaluate(() => {
        const doc = (globalThis as unknown as {
          document?: {
            body?: { innerText?: string; scrollWidth?: number };
            documentElement?: { clientWidth?: number };
            querySelectorAll?: (selector: string) => { length: number };
          };
        }).document;
        const bodyText = (doc?.body?.innerText ?? '').trim();
        const hasErrorOverlay = (doc?.querySelectorAll?.('vite-error-overlay, #__vite_error_overlay')?.length ?? 0) > 0;
        const textLen = bodyText.length;
        const overflowPx = (doc?.body?.scrollWidth ?? 0) - (doc?.documentElement?.clientWidth ?? 0);
        const interactiveCount = doc?.querySelectorAll?.('button, a[href], input, select, textarea')?.length ?? 0;
        return { textLen, overflowPx, interactiveCount, hasErrorOverlay, bodySample: bodyText.slice(0, 20_000) };
      });

      // Execute interactive E2E user journey steps (click/fill/assert) before taking the final screenshot
      // so Vision Self-Heal sees the exact screen state where an interactive step failed.
      let flowExecution: Awaited<ReturnType<typeof executeInteractiveFlowOnPage>> | null = null;
      if (options.flowSteps && options.flowSteps.length > 0) {
        flowExecution = await executeInteractiveFlowOnPage({
          page,
          baseUrl: parsed.origin,
          steps: options.flowSteps,
          stepTimeoutMs: Math.min(6_000, Math.max(2_000, Math.floor(options.timeoutMs / Math.max(2, options.flowSteps.length)))),
          isLoopbackUrl,
        });

        const postFlowUrl = page.url?.() ?? parsed.toString();
        if (ssrfBlockedTarget || !isLoopbackUrl(postFlowUrl)) {
          return {
            status: 'failed',
            exitCode: 1,
            stdout: '',
            stderr: `Blocked non-loopback navigation/redirect during interactive E2E flow: "${ssrfBlockedTarget ?? postFlowUrl}"`,
            durationMs: Date.now() - start,
          };
        }
      }

      mkdirSync(outDir, { recursive: true });
      const screenshotPath = join(outDir, `qa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`);
      await page.screenshot({ path: screenshotPath, fullPage: false });

      const expectedTerms = options.expectedTerms ?? [];
      const lowerBody = `${title}\n${domCheck.bodySample}`.toLowerCase();
      const matchedTerms = expectedTerms.filter((term) => lowerBody.includes(term.toLowerCase()));
      const missingTerms = expectedTerms.filter((term) => !lowerBody.includes(term.toLowerCase()));

      const problems: string[] = [];
      if (httpStatus >= 400 || httpStatus === 0) problems.push(`HTTP status ${httpStatus}`);
      if (pageErrors.length > 0) problems.push(`${pageErrors.length} uncaught exception(s): ${pageErrors[0]}`);
      if (consoleErrors.length > 0) problems.push(`${consoleErrors.length} console error(s): ${consoleErrors[0]}`);
      if (failedRequests.length > 0) problems.push(`${failedRequests.length} failed request(s): ${failedRequests[0]}`);
      if (domCheck.hasErrorOverlay) problems.push('The dev server shows a build error overlay');
      const crashText = ['Application error: a client-side exception', 'Unhandled Runtime Error']
        .find((text) => domCheck.bodySample.includes(text));
      if (crashText) problems.push(`The page shows "${crashText}"`);
      if (domCheck.textLen === 0) problems.push('Rendered page body has no visible text (possible blank screen)');
      if (options.requireExpectedTerms && missingTerms.length > 0) {
        problems.push(`Missing SPEC acceptance content: ${missingTerms.map((t) => `"${t}"`).join(', ')}`);
      }
      if (flowExecution && !flowExecution.ok && flowExecution.failureSummary) {
        problems.push(flowExecution.failureSummary);
      }

      const meta = {
        mode: 'playwright',
        url: parsed.toString(),
        title,
        httpStatus,
        consoleErrors,
        pageErrors,
        failedRequests,
        textLen: domCheck.textLen,
        overflowPx: domCheck.overflowPx,
        interactiveCount: domCheck.interactiveCount,
        matchedTerms,
        missingTerms,
        interactiveFlow: flowExecution
          ? {
              ok: flowExecution.ok,
              stepsExecuted: flowExecution.stepsExecuted,
              results: flowExecution.results,
            }
          : undefined,
      };

      if (options.recordVideo) {
        // The result is settled by now, and toured routes get their own check, so ignore errors here.
        await page.waitForTimeout?.(VIDEO_HOLD_MS);
        for (const url of options.tourUrls ?? []) {
          await page.goto(url, { waitUntil: 'networkidle', timeout: 8_000 }).catch(() => null);
          await page.waitForTimeout?.(VIDEO_HOLD_MS);
        }
      }

      if (problems.length > 0) {
        return {
          status: 'failed',
          exitCode: 1,
          stdout: `Playwright QA captured screenshot (${title || parsed.toString()})`,
          stderr: `Browser QA failed: ${problems.join(' | ')}`,
          durationMs: Date.now() - start,
          screenshotPath,
          meta,
        };
      }

      return {
        status: 'passed',
        exitCode: 0,
        stdout: `Browser QA passed (Playwright): HTTP ${httpStatus}, title="${title}", 0 console/page/network errors, ${domCheck.textLen} visible chars`,
        stderr: '',
        durationMs: Date.now() - start,
        screenshotPath,
        meta,
      };
    } catch (err) {
      return {
        status: 'failed',
        exitCode: 1,
        stdout: '',
        stderr: `Playwright QA error: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Date.now() - start,
      };
    } finally {
      // Closing the page finishes writing the video.
      await page?.close?.().catch(() => { /* ignore */ });
      if (options.recordVideo) {
        // Popups are recorded to files of their own, so name the main page's video.
        const recorded = await page?.video?.()?.path().catch(() => null);
        if (recorded && existsSync(recorded)) renameSync(recorded, join(outDir, VIDEO_FILE_NAME));
      }
      if (browser) {
        await browser.close().catch(() => { /* ignore */ });
      }
    }
  }

  // Graceful fallback: HTTP + HTML runtime integrity check when Playwright is not installed
  try {
    const { response: res, finalUrl } = await fetchLoopbackSafely(
      parsed.toString(),
      Math.max(2_000, Math.min(options.timeoutMs, 12_000)),
    );
    const html = await res.text();

    if (res.status >= 400) {
      return {
        status: 'failed',
        exitCode: res.status,
        stdout: '',
        stderr: `Browser QA (HTTP fallback) failed: HTTP ${res.status} ${res.statusText} at ${finalUrl}`,
        durationMs: Date.now() - start,
      };
    }

    const fatalMarkers = [
      '__vite_error_overlay',
      'Application error: a client-side exception',
      'Unhandled Runtime Error',
      'SyntaxError:',
    ];
    const hit = fatalMarkers.find((m) => html.includes(m));
    if (hit) {
      return {
        status: 'failed',
        exitCode: 1,
        stdout: html.slice(0, 600),
        stderr: `Browser QA (HTTP fallback) detected fatal runtime marker: ${hit}`,
        durationMs: Date.now() - start,
      };
    }

    if (!html.trim()) {
      return {
        status: 'failed',
        exitCode: 1,
        stdout: '',
        stderr: `Browser QA (HTTP fallback) failed: empty HTML response from ${parsed.toString()}`,
        durationMs: Date.now() - start,
      };
    }

    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const title = titleMatch?.[1]?.trim() ?? '';
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    const bodyHtml = bodyMatch ? bodyMatch[1]! : html.replace(/<head[\s\S]*?<\/head>/gi, ' ');
    const visibleBodyText = bodyHtml
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const visibleTextLen = visibleBodyText.length;
    const isClientSpaShell = visibleTextLen < 12 && /<script\b/i.test(html);

    const strippedLower = `${title} ${visibleBodyText}`.toLowerCase();
    const expectedTerms = options.expectedTerms ?? [];
    const matchedTerms = expectedTerms.filter((term) => strippedLower.includes(term.toLowerCase()));
    const missingTerms = expectedTerms.filter((term) => !strippedLower.includes(term.toLowerCase()));

    if (options.requireExpectedTerms && missingTerms.length > 0 && !isClientSpaShell) {
      return {
        status: 'failed',
        exitCode: 1,
        stdout: `HTTP ${res.status} at ${finalUrl} (title="${title}")`,
        stderr: `Browser QA (HTTP fallback) missing SPEC acceptance content: ${missingTerms.map((t) => `"${t}"`).join(', ')}`,
        durationMs: Date.now() - start,
        meta: {
          mode: 'http_fallback',
          url: parsed.toString(),
          title,
          httpStatus: res.status,
          bytes: html.length,
          visibleTextLen,
          isClientSpaShell,
          matchedTerms,
          missingTerms,
        },
      };
    }

    return {
      status: 'passed',
      exitCode: 0,
      stdout: `Browser QA passed (HTTP fallback — install 'playwright' for full screenshot & console capture): HTTP ${res.status}, title="${title}", ${html.length} bytes`,
      stderr: '',
      durationMs: Date.now() - start,
      meta: {
        mode: 'http_fallback',
        url: parsed.toString(),
        title,
        httpStatus: res.status,
        bytes: html.length,
        visibleTextLen,
        isClientSpaShell,
        matchedTerms,
        missingTerms,
      },
    };
  } catch (err) {
    return {
      status: 'timeout',
      exitCode: 124,
      stdout: '',
      stderr: `Browser QA probe failed for ${parsed.toString()}: ${err instanceof Error ? err.message : String(err)}`,
      durationMs: Date.now() - start,
    };
  }
}
