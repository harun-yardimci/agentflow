import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';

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
  request: () => { url: () => string };
  continue: () => Promise<void>;
  abort: (reason?: string) => Promise<void>;
}

interface PlaywrightBrowserLike {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<PlaywrightPageLike>;
  close: () => Promise<void>;
}

interface PlaywrightPageLike {
  on: (event: string, listener: (arg: unknown) => void) => void;
  route: (url: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void) => Promise<void>;
  goto: (url: string, opts?: { waitUntil?: string; timeout?: number }) => Promise<{ status: () => number } | null>;
  title: () => Promise<string>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<Buffer>;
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
  chromium?: { launch: (opts?: { headless?: boolean }) => Promise<PlaywrightBrowserLike> };
}

async function tryLoadPlaywright(): Promise<PlaywrightModuleLike | null> {
  try {
    const modName = 'playwright';
    const mod = (await import(modName)) as PlaywrightModuleLike;
    if (mod?.chromium?.launch) return mod;
  } catch {
    // Playwright optional dependency not installed
  }
  return null;
}

/**
 * Browser-in-the-Loop QA Gate (`browser_qa`):
 * - Strictly enforces localhost/127.0.0.1 target URLs (anti-SSRF).
 * - When Playwright is installed, boots headless Chromium (1280x800), checks console errors,
 *   uncaught page errors, HTTP >=400 responses, blank-screen detection, and saves a visual
 *   screenshot artifact.
 * - When Playwright is not installed, gracefully verifies DOM/HTML integrity over HTTP with
 *   clear diagnostic output so the pipeline never crashes on missing optional browsers.
 */
export async function runBrowserQaGate(options: {
  urlSpec: string;
  pipelineId: string;
  timeoutMs: number;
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
    try {
      browser = await pw.chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

      // Enforce loopback-only network access for redirects and subresources inside Playwright
      await page.route('**/*', async (route) => {
        const reqUrl = route.request().url();
        if (isLoopbackUrl(reqUrl)) {
          await route.continue();
        } else {
          await route.abort('blockedbyclient');
        }
      });

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const failedRequests: string[] = [];

      page.on('console', (msg: unknown) => {
        const rec = msg as { type?: () => string; text?: () => string };
        if (rec.type?.() === 'error') {
          consoleErrors.push((rec.text?.() ?? 'console.error').slice(0, 240));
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

      const httpStatus = response?.status() ?? 0;
      const title = await page.title().catch(() => '');
      const domCheck = await page.evaluate(() => {
        const doc = (globalThis as unknown as {
          document?: {
            body?: { innerText?: string; scrollWidth?: number };
            documentElement?: { clientWidth?: number };
          };
        }).document;
        const textLen = (doc?.body?.innerText ?? '').trim().length;
        const overflowPx = (doc?.body?.scrollWidth ?? 0) - (doc?.documentElement?.clientWidth ?? 0);
        return { textLen, overflowPx };
      });

      const outDir = join(getGateArtifactsBaseDir(), options.pipelineId.replace(/[^a-zA-Z0-9_-]/g, '_'));
      mkdirSync(outDir, { recursive: true });
      const screenshotPath = join(outDir, `qa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`);
      await page.screenshot({ path: screenshotPath, fullPage: false });

      const problems: string[] = [];
      if (httpStatus >= 400 || httpStatus === 0) problems.push(`HTTP status ${httpStatus}`);
      if (pageErrors.length > 0) problems.push(`${pageErrors.length} uncaught exception(s): ${pageErrors[0]}`);
      if (consoleErrors.length > 0) problems.push(`${consoleErrors.length} console error(s): ${consoleErrors[0]}`);
      if (failedRequests.length > 0) problems.push(`${failedRequests.length} failed request(s): ${failedRequests[0]}`);
      if (domCheck.textLen === 0) problems.push('Rendered page body has no visible text (possible blank screen)');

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
      };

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
    return {
      status: 'passed',
      exitCode: 0,
      stdout: `Browser QA passed (HTTP fallback — install 'playwright' for full screenshot & console capture): HTTP ${res.status}, title="${title}", ${html.length} bytes`,
      stderr: '',
      durationMs: Date.now() - start,
      meta: { mode: 'http_fallback', url: parsed.toString(), title, httpStatus: res.status, bytes: html.length },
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
