/**
 * AgentFlow 3.0 Interactive E2E Flow Parser & Executor:
 * Extracts real multi-step user journeys (goto, fill, click, press, assert_text, assert_url)
 * from `SPEC.md` (`e2e` JSON fenced blocks or natural-language acceptance criteria)
 * and executes them against headless Chromium via Playwright with loopback-only SSRF guards.
 */

export type E2eStepAction =
  | 'goto'
  | 'fill'
  | 'click'
  | 'press'
  | 'assert_text'
  | 'assert_url'
  | 'wait';

export interface E2eFlowStep {
  action: E2eStepAction;
  target?: string;
  value?: string;
}

export interface E2eStepResult {
  step: E2eFlowStep;
  passed: boolean;
  detail: string;
}

export interface E2eFlowExecutionResult {
  ok: boolean;
  stepsExecuted: number;
  results: E2eStepResult[];
  failureSummary?: string;
}

export interface InteractiveLocatorLike {
  first: () => InteractiveLocatorLike;
  count: () => Promise<number>;
  click: (opts?: { timeout?: number }) => Promise<void>;
  fill: (value: string, opts?: { timeout?: number }) => Promise<void>;
  press: (key: string, opts?: { timeout?: number }) => Promise<void>;
}

export interface InteractivePageLike {
  goto: (url: string, opts?: { waitUntil?: string; timeout?: number }) => Promise<unknown>;
  url?: () => string;
  evaluate: <T>(fn: () => T) => Promise<T>;
  locator?: (selector: string) => InteractiveLocatorLike;
  getByLabel?: (text: string, opts?: { exact?: boolean }) => InteractiveLocatorLike;
  getByPlaceholder?: (text: string, opts?: { exact?: boolean }) => InteractiveLocatorLike;
  getByRole?: (role: string, opts?: { name?: string | RegExp }) => InteractiveLocatorLike;
  getByText?: (text: string, opts?: { exact?: boolean }) => InteractiveLocatorLike;
  waitForTimeout?: (ms: number) => Promise<void>;
}

const VALID_ACTIONS = new Set<E2eStepAction>([
  'goto',
  'fill',
  'click',
  'press',
  'assert_text',
  'assert_url',
  'wait',
]);
const MAX_FLOW_STEPS = 25;

function sanitizeStep(raw: unknown): E2eFlowStep | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const action = typeof rec.action === 'string' ? rec.action.trim().toLowerCase() as E2eStepAction : null;
  if (!action || !VALID_ACTIONS.has(action)) return null;

  const target = typeof rec.target === 'string' ? rec.target.trim().slice(0, 200) : undefined;
  const value = typeof rec.value === 'string' ? rec.value.slice(0, 400) : undefined;

  if (action === 'goto' && (!target || !target.startsWith('/'))) return null;
  if (action === 'fill' && (!target || value === undefined)) return null;
  if (action === 'click' && !target) return null;
  if (action === 'press' && !value) return null;
  if ((action === 'assert_text' || action === 'assert_url') && !value) return null;

  return { action, target, value };
}

/**
 * Parse interactive E2E user journey steps from `SPEC.md` and acceptance criteria.
 * Supports:
 *  1) Explicit fenced ```e2e ... ``` JSON step arrays in SPEC.md
 *  2) Natural-language steps in acceptance criteria / SPEC lines (e.g.
 *     `visit "/signup"`, `fill "Email" with "a@b.com"`, `click "Create Account"`,
 *     `redirects to "/dashboard"`, `displays "Welcome"`).
 */
export function parseInteractiveE2eFlows(
  specMarkdown: string,
  acceptanceCriteria: string[] = [],
): E2eFlowStep[] {
  const steps: E2eFlowStep[] = [];

  // 1. Explicit ```e2e JSON block inside SPEC.md
  const fencedRe = /```(?:e2e|json\s+e2e)\s*([\s\S]*?)```/gi;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = fencedRe.exec(specMarkdown)) !== null) {
    try {
      const parsed = JSON.parse(blockMatch[1]!.trim()) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { steps?: unknown }).steps)
            ? (parsed as { steps: unknown[] }).steps
            : []);
      for (const item of arr) {
        const clean = sanitizeStep(item);
        if (clean && steps.length < MAX_FLOW_STEPS) {
          steps.push(clean);
        }
      }
    } catch {
      // Ignore malformed e2e JSON blocks cleanly
    }
  }

  if (steps.length > 0) {
    return steps;
  }

  // 2. Natural-language journey extraction from acceptance criteria + SPEC flow lines
  const lines = [
    ...acceptanceCriteria,
    ...specMarkdown
      .split('\n')
      .filter((line) => /^\s*[-*\d.)]+\s+/.test(line) && /(click|fill|type|visit|navigate|submit|redirect|expect|shows|displays)/i.test(line)),
  ];

  for (const line of lines) {
    if (steps.length >= MAX_FLOW_STEPS) break;
    // Split chained clauses like `visit "/login", fill "Email" with "a@b.com", click "Sign In", then shows "Dashboard"`
    const clauses = line.split(/\s*(?:->|→|,\s*then\b|;\s*|\band\s+then\b)\s*/i);
    for (const clause of clauses) {
      if (steps.length >= MAX_FLOW_STEPS) break;
      const c = clause.trim();
      if (!c) continue;

      const gotoMatch = c.match(/\b(?:visit|open|navigate\s+to|go\s+to)\s+[`"'"]?(\/[a-z0-9/_-]{0,64})[`"'"]?/i);
      if (gotoMatch?.[1]) {
        const route = gotoMatch[1];
        if (!route.startsWith('/api/') && !route.includes('.')) {
          steps.push({ action: 'goto', target: route });
        }
      }

      const fillEnterMatch = c.match(/\b(?:fill|enter)\s+["']([^"']{1,80})["']\s+(?:with|as)\s+["']([^"']{0,160})["']/i);
      const typeMatch = fillEnterMatch
        ? null
        : c.match(/\btype\s+["']([^"']{0,160})["']\s+(?:in|into)\s+["']([^"']{1,80})["']/i);
      if (fillEnterMatch) {
        const target = fillEnterMatch[1]?.trim();
        const value = fillEnterMatch[2] ?? '';
        if (target) {
          steps.push({ action: 'fill', target, value });
        }
      } else if (typeMatch) {
        const target = typeMatch[2]?.trim();
        const value = typeMatch[1] ?? '';
        if (target) {
          steps.push({ action: 'fill', target, value });
        }
      }

      const clickMatch = c.match(/\b(?:click|tap|submit)\s+(?:on\s+)?(?:the\s+)?["']([^"']{1,80})["']/i);
      if (clickMatch?.[1]) {
        steps.push({ action: 'click', target: clickMatch[1].trim() });
      }

      const redirectMatch = c.match(/\b(?:redirects?\s+to|url\s+(?:contains|equals|is))\s+[`"'"]?(\/[a-z0-9/_-]{1,64})[`"'"]?/i);
      if (redirectMatch?.[1]) {
        steps.push({ action: 'assert_url', value: redirectMatch[1] });
      }

      const assertTextMatch = c.match(/\b(?:shows?|displays?|renders?|contains?|expects?|sees?)\s+["']([^"']{2,100})["']/i);
      if (assertTextMatch?.[1]) {
        steps.push({ action: 'assert_text', value: assertTextMatch[1].trim() });
      }
    }
  }

  // Only treat as an interactive flow if at least one interactive action (fill/click/press/goto) exists
  const hasInteractiveAction = steps.some((s) => ['fill', 'click', 'press'].includes(s.action));
  return hasInteractiveAction ? steps.slice(0, MAX_FLOW_STEPS) : [];
}

async function resolveInputLocator(
  page: InteractivePageLike,
  target: string,
): Promise<InteractiveLocatorLike | null> {
  // Explicit CSS selector if prefixed with # / . / [
  if (/^[#.[]/.test(target) && page.locator) {
    const loc = page.locator(target).first();
    if ((await loc.count().catch(() => 0)) > 0) return loc;
  }
  if (page.getByLabel) {
    const loc = page.getByLabel(target, { exact: false }).first();
    if ((await loc.count().catch(() => 0)) > 0) return loc;
  }
  if (page.getByPlaceholder) {
    const loc = page.getByPlaceholder(target, { exact: false }).first();
    if ((await loc.count().catch(() => 0)) > 0) return loc;
  }
  if (page.getByRole) {
    const loc = page.getByRole('textbox', { name: new RegExp(escapeRegex(target), 'i') }).first();
    if ((await loc.count().catch(() => 0)) > 0) return loc;
  }
  if (page.locator) {
    const safeAttr = target.replace(/["\\]/g, '');
    const byName = page.locator(`input[name="${safeAttr}"], textarea[name="${safeAttr}"]`).first();
    if ((await byName.count().catch(() => 0)) > 0) return byName;
  }
  return null;
}

async function resolveClickableLocator(
  page: InteractivePageLike,
  target: string,
): Promise<InteractiveLocatorLike | null> {
  if (/^[#.[]/.test(target) && page.locator) {
    const loc = page.locator(target).first();
    if ((await loc.count().catch(() => 0)) > 0) return loc;
  }
  const re = new RegExp(escapeRegex(target), 'i');
  if (page.getByRole) {
    for (const role of ['button', 'link', 'menuitem', 'tab']) {
      const loc = page.getByRole(role, { name: re }).first();
      if ((await loc.count().catch(() => 0)) > 0) return loc;
    }
  }
  if (page.getByText) {
    const loc = page.getByText(target, { exact: false }).first();
    if ((await loc.count().catch(() => 0)) > 0) return loc;
  }
  return null;
}

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Execute an ordered list of interactive E2E user steps on an already-open Playwright page.
 * Stops cleanly at the first failing step so the caller can snapshot the exact failure screen.
 */
export async function executeInteractiveFlowOnPage(options: {
  page: InteractivePageLike;
  baseUrl: string;
  steps: E2eFlowStep[];
  stepTimeoutMs?: number;
  isLoopbackUrl: (urlStr: string) => boolean;
}): Promise<E2eFlowExecutionResult> {
  const { page, baseUrl, steps, isLoopbackUrl } = options;
  const timeout = Math.max(1500, Math.min(options.stepTimeoutMs ?? 5_000, 12_000));
  const results: E2eStepResult[] = [];

  for (const step of steps) {
    try {
      if (step.action === 'goto') {
        const dest = new URL(step.target ?? '/', baseUrl).toString();
        if (!isLoopbackUrl(dest)) {
          throw new Error(`Blocked non-loopback E2E goto target: ${dest}`);
        }
        await page.goto(dest, { waitUntil: 'networkidle', timeout });
        results.push({ step, passed: true, detail: `Navigated to ${step.target}` });
        continue;
      }

      if (step.action === 'fill') {
        const loc = await resolveInputLocator(page, step.target ?? '');
        if (!loc) {
          throw new Error(`Could not locate input field matching "${step.target}"`);
        }
        await loc.fill(step.value ?? '', { timeout });
        results.push({ step, passed: true, detail: `Filled "${step.target}"` });
        continue;
      }

      if (step.action === 'click') {
        const loc = await resolveClickableLocator(page, step.target ?? '');
        if (!loc) {
          throw new Error(`Could not locate clickable element matching "${step.target}"`);
        }
        await loc.click({ timeout });
        await page.waitForTimeout?.(250);
        results.push({ step, passed: true, detail: `Clicked "${step.target}"` });
        continue;
      }

      if (step.action === 'press') {
        const loc = step.target ? await resolveInputLocator(page, step.target) : null;
        if (loc) {
          await loc.press(step.value ?? 'Enter', { timeout });
        } else if (page.locator) {
          await page.locator('body').first().press(step.value ?? 'Enter', { timeout });
        }
        await page.waitForTimeout?.(200);
        results.push({ step, passed: true, detail: `Pressed "${step.value}"` });
        continue;
      }

      if (step.action === 'wait') {
        const ms = Math.min(3_000, Math.max(50, Number.parseInt(step.value ?? '300', 10) || 300));
        await page.waitForTimeout?.(ms);
        results.push({ step, passed: true, detail: `Waited ${ms}ms` });
        continue;
      }

      if (step.action === 'assert_url') {
        const curUrl = page.url?.() ?? '';
        const expected = step.value ?? '';
        if (!curUrl.includes(expected)) {
          throw new Error(`Expected URL to contain "${expected}", got "${curUrl}"`);
        }
        results.push({ step, passed: true, detail: `URL matched "${expected}"` });
        continue;
      }

      if (step.action === 'assert_text') {
        const expected = step.value ?? '';
        const bodyText = await page.evaluate(() => {
          const doc = (globalThis as unknown as { document?: { body?: { innerText?: string } } }).document;
          return (doc?.body?.innerText ?? '').trim();
        });
        if (!bodyText.toLowerCase().includes(expected.toLowerCase())) {
          throw new Error(`Expected page text "${expected}" was not found`);
        }
        results.push({ step, passed: true, detail: `Verified text "${expected}"` });
        continue;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ step, passed: false, detail: msg });
      return {
        ok: false,
        stepsExecuted: results.length,
        results,
        failureSummary: `E2E flow failed at step ${results.length} (${step.action} ${step.target ?? step.value ?? ''}): ${msg}`,
      };
    }
  }

  return {
    ok: true,
    stepsExecuted: results.length,
    results,
  };
}
