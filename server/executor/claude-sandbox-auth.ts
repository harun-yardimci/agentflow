import { execFile } from 'node:child_process';
import { platform, userInfo } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Status checks must never prompt for Keychain access. Only the server process can opt in. */
export function claudeSandboxAuth(env: Record<string, string | undefined> = process.env) {
  if (env.ANTHROPIC_API_KEY?.trim()) return 'api_key';
  if (env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return 'oauth_token';
  if (process.env.AGENTFLOW_DOCKER_CLAUDE_LOGIN !== '1') return 'disabled';
  if (platform() !== 'darwin' || process.env.CLAUDE_CONFIG_DIR) return 'unsupported_profile';
  return 'keychain';
}

/** Pass only the current access token. Never forward the refresh token or the Keychain record. */
export async function readClaudeLogin(): Promise<{ token: string; endpoint: string }> {
  if (claudeSandboxAuth() !== 'keychain') throw new Error('Claude Code Keychain sharing is unavailable.');

  // DOCKER_CONTEXT takes precedence over DOCKER_HOST. Pin the checked socket
  // for this launch even if the active context changes while Keychain prompts.
  const endpoint = process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT
    ? process.env.DOCKER_HOST
    : (await execFileAsync('docker', [
      'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}',
    ], { timeout: 3000 })).stdout.trim();
  if (!endpoint.startsWith('unix:///')) throw new Error('Claude Code login sharing requires a local Docker socket.');

  try {
    const { stdout } = await execFileAsync('/usr/bin/security', [
      'find-generic-password', '-a', userInfo().username, '-s', 'Claude Code-credentials', '-w',
    ], { timeout: 30_000, maxBuffer: 128 * 1024 });
    const login = JSON.parse(stdout)?.claudeAiOauth;
    const token = login?.accessToken;
    if (typeof token === 'string' && /^[!-~]+$/.test(token) &&
        Number.isFinite(login.expiresAt) && login.expiresAt > Date.now()) {
      return { token, endpoint };
    }
  } catch {
    // Subprocess and JSON parse errors can include credential data.
  }
  throw new Error('Claude Code authentication required. Renew the default macOS login or set CLAUDE_CODE_OAUTH_TOKEN.');
}
