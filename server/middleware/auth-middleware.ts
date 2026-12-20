import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../db/connection.js';
import { decrypt, encrypt } from '../lib/crypto.js';
import { AppError } from './error-handler.js';

const SESSION_COOKIE_NAME = 'af_session';
const LOGIN_RATE_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_FAILURES = 10;

interface LoginFailureBucket {
  count: number;
  windowStart: number;
}

const loginFailuresByIp = new Map<string, LoginFailureBucket>();

function normalizeRoutePath(pathStr: string): string {
  const cleaned = pathStr.replace(/\/+$/, '');
  return cleaned || '/';
}

export function getLoginClientKey(req: Request): string {
  return (req.ip || req.socket?.remoteAddress || 'unknown').trim();
}

export function checkLoginRateLimit(clientKey: string): void {
  const now = Date.now();
  const bucket = loginFailuresByIp.get(clientKey);
  if (!bucket) return;
  if (now - bucket.windowStart >= LOGIN_RATE_WINDOW_MS) {
    loginFailuresByIp.delete(clientKey);
    return;
  }
  if (bucket.count >= LOGIN_MAX_FAILURES) {
    const retrySec = Math.max(1, Math.ceil((LOGIN_RATE_WINDOW_MS - (now - bucket.windowStart)) / 1000));
    throw new AppError(429, `Too many failed sign-in attempts — retry in ${retrySec}s`);
  }
}

export function recordLoginFailure(clientKey: string): void {
  const now = Date.now();
  if (loginFailuresByIp.size > 500) {
    for (const [k, b] of loginFailuresByIp.entries()) {
      if (now - b.windowStart >= LOGIN_RATE_WINDOW_MS) {
        loginFailuresByIp.delete(k);
      }
    }
  }
  const existing = loginFailuresByIp.get(clientKey);
  if (!existing || now - existing.windowStart >= LOGIN_RATE_WINDOW_MS) {
    loginFailuresByIp.set(clientKey, { count: 1, windowStart: now });
  } else {
    existing.count += 1;
  }
}

export function clearLoginFailures(clientKey: string): void {
  loginFailuresByIp.delete(clientKey);
}

export function resetLoginRateLimiter(): void {
  loginFailuresByIp.clear();
}

let activeBindHost = process.env.AGENTFLOW_HOST?.trim() || '127.0.0.1';

export function setActiveBindHost(host: string): void {
  activeBindHost = host.trim() || '127.0.0.1';
}

export function isBoundToNonLoopback(): boolean {
  return activeBindHost !== '127.0.0.1' && activeBindHost !== 'localhost' && activeBindHost !== '::1';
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

function readSetting(key: string): string {
  try {
    const db = getDb();
    const row = db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value?.trim() ?? '';
  } catch {
    return '';
  }
}

export function getAllowedRemoteOrigins(): string[] {
  const fromEnv = process.env.AGENTFLOW_ALLOWED_ORIGINS?.trim() ?? '';
  const fromDb = readSetting('remote_allowed_origins');
  const combined = [fromEnv, fromDb].filter(Boolean).join(',');
  return combined
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter((o) => /^https?:\/\/[^/\s]+$/i.test(o));
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

/** Constant-time token comparison using SHA-256 digests so token length is never leaked via timing */
export function verifyTokenConstantTime(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  const h1 = createHash('sha256').update(candidate).digest();
  const h2 = createHash('sha256').update(expected).digest();
  return timingSafeEqual(h1, h2);
}

/** Resolve active expected API token (env var takes precedence over encrypted DB setting) */
export function resolveActiveApiToken(): {
  enabled: boolean;
  token: string | null;
  envTokenActive: boolean;
  decryptError: boolean;
} {
  const envToken = process.env.AGENTFLOW_API_TOKEN?.trim() ?? '';
  if (envToken) {
    return { enabled: true, token: envToken, envTokenActive: true, decryptError: false };
  }

  const enabled = readSetting('remote_auth_enabled') === 'true';
  if (!enabled) {
    return { enabled: false, token: null, envTokenActive: false, decryptError: false };
  }

  const rawStored = readSetting('remote_api_token');
  if (!rawStored) {
    return { enabled: true, token: null, envTokenActive: false, decryptError: true };
  }

  try {
    const decrypted = decrypt(rawStored).trim();
    if (!decrypted) {
      return { enabled: true, token: null, envTokenActive: false, decryptError: true };
    }
    return { enabled: true, token: decrypted, envTokenActive: false, decryptError: false };
  } catch {
    return { enabled: true, token: null, envTokenActive: false, decryptError: true };
  }
}

export function extractRequestToken(req: Request): string {
  const authHeader = req.header('authorization')?.trim() ?? '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const headerToken = req.header('x-agentflow-token')?.trim();
  if (headerToken) return headerToken;

  const cookies = parseCookieHeader(req.header('cookie'));
  if (cookies[SESSION_COOKIE_NAME]) return cookies[SESSION_COOKIE_NAME]!;

  // EventSource cannot set custom headers cross-origin; allow query token strictly on SSE stream routes
  const fullPath = normalizeRoutePath(`${req.baseUrl}${req.path}`);
  if (req.method === 'GET' && (fullPath === '/api/events/stream' || fullPath === '/mcp/sse')) {
    const qTok = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    if (qTok) return qTok;
  }

  return '';
}

export function setAuthSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps = req.secure || req.header('x-forwarded-proto') === 'https';
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=2592000',
  ];
  if (isHttps) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearAuthSessionCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
  );
}

export function getRemoteAuthStatus(req: Request): RemoteAuthStatus {
  const resolved = resolveActiveApiToken();
  const rawStored = readSetting('remote_api_token');
  const bindHost = activeBindHost;

  let authenticated = !resolved.enabled;
  if (resolved.enabled && resolved.token) {
    const provided = extractRequestToken(req);
    authenticated = verifyTokenConstantTime(provided, resolved.token);
  }

  return {
    authRequired: resolved.enabled,
    authenticated,
    remoteAuthEnabled: resolved.enabled,
    envTokenActive: resolved.envTokenActive,
    hasStoredToken: Boolean(rawStored),
    bindHost,
    allowedOrigins: getAllowedRemoteOrigins(),
  };
}

/** Generate and persist a new 192-bit encrypted API token and activate remote auth */
export function rotateRemoteApiToken(): { token: string } {
  if (process.env.AGENTFLOW_API_TOKEN?.trim()) {
    throw new AppError(409, 'API token is controlled by AGENTFLOW_API_TOKEN environment variable — update the env var to rotate');
  }
  const token = `af_live_${randomBytes(24).toString('hex')}`;
  const db = getDb();
  const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  db.transaction(() => {
    upsert.run('remote_api_token', encrypt(token));
    upsert.run('remote_auth_enabled', 'true');
  })();
  return { token };
}

export function disableRemoteAuth(): { disabled: boolean; envTokenActive: boolean; boundNonLoopback?: boolean } {
  if (process.env.AGENTFLOW_API_TOKEN?.trim()) {
    return { disabled: false, envTokenActive: true };
  }
  if (isBoundToNonLoopback() && process.env.AGENTFLOW_ALLOW_UNAUTHENTICATED_REMOTE !== 'true') {
    return { disabled: false, envTokenActive: false, boundNonLoopback: true };
  }
  const db = getDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('remote_auth_enabled', 'false')").run();
  return { disabled: true, envTokenActive: false };
}

const PUBLIC_API_PATHS = new Set([
  '/api/health',
  '/api/auth/status',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/webhooks/github',
  '/api/webhooks/trigger',
]);

/**
 * Express middleware enforcing optional Bearer / X-AgentFlow-Token / HttpOnly cookie auth
 * across all `/api/*` and `/mcp/*` endpoints when remote auth is enabled.
 * Always fails closed when auth is enabled but the stored token cannot be decrypted.
 */
export function remoteAuthMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const fullPath = normalizeRoutePath(`${req.baseUrl}${req.path}`);
  if (PUBLIC_API_PATHS.has(fullPath)) {
    next();
    return;
  }

  const resolved = resolveActiveApiToken();
  if (!resolved.enabled) {
    next();
    return;
  }

  if (resolved.decryptError || !resolved.token) {
    next(new AppError(500, 'Remote auth is enabled but API token could not be decrypted — set AGENTFLOW_API_TOKEN or rotate token'));
    return;
  }

  const candidate = extractRequestToken(req);
  if (!verifyTokenConstantTime(candidate, resolved.token)) {
    next(new AppError(401, 'Authentication required: provide Authorization: Bearer <token> or sign in via dashboard'));
    return;
  }

  next();
}
