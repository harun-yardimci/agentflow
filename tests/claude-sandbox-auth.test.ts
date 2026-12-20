import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeSandboxAuth, readClaudeLogin } from '../server/executor/claude-sandbox-auth.js';

// Never consult a developer's real Keychain or Docker context.
const { execute, platform } = vi.hoisted(() => ({ execute: vi.fn(), platform: vi.fn() }));
vi.mock('node:child_process', () => ({
  execFile: (file: string, args: string[], _options: unknown, done: (err: unknown, result?: unknown) => void) => {
    try {
      done(null, { stdout: execute(file, args) });
    } catch (err) {
      done(err);
    }
  },
}));
vi.mock('node:os', () => ({ platform, userInfo: () => ({ username: 'tester' }) }));

describe('Claude Code sandbox login', () => {
  beforeEach(() => {
    platform.mockReturnValue('darwin');
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', undefined);
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    vi.stubEnv('AGENTFLOW_DOCKER_CLAUDE_LOGIN', '1');
    vi.stubEnv('DOCKER_HOST', 'unix:///local.sock');
    vi.stubEnv('DOCKER_CONTEXT', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    execute.mockReset();
  });

  it('requires server opt-in and never reads credentials for status or explicit keys', async () => {
    expect(claudeSandboxAuth()).toBe('keychain');
    expect(claudeSandboxAuth({ CLAUDE_CODE_OAUTH_TOKEN: 'token' })).toBe('oauth_token');
    expect(claudeSandboxAuth({ ANTHROPIC_API_KEY: 'key' })).toBe('api_key');
    vi.stubEnv('AGENTFLOW_DOCKER_CLAUDE_LOGIN', undefined);
    expect(claudeSandboxAuth({ AGENTFLOW_DOCKER_CLAUDE_LOGIN: '1' })).toBe('disabled');
    await expect(readClaudeLogin()).rejects.toThrow(/unavailable/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses unsupported profiles and remote contexts before reading Keychain', async () => {
    platform.mockReturnValue('linux');
    await expect(readClaudeLogin()).rejects.toThrow(/unavailable/);
    platform.mockReturnValue('darwin');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/another/profile');
    await expect(readClaudeLogin()).rejects.toThrow(/unavailable/);
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
    vi.stubEnv('DOCKER_HOST', 'tcp://remote:2376');
    await expect(readClaudeLogin()).rejects.toThrow(/local Docker/);
    expect(execute).not.toHaveBeenCalled();
    vi.stubEnv('DOCKER_HOST', 'unix:///local.sock');
    vi.stubEnv('DOCKER_CONTEXT', 'remote');
    execute.mockReturnValue('ssh://remote');
    await expect(readClaudeLogin()).rejects.toThrow(/local Docker/);
    expect(execute).toHaveBeenCalledExactlyOnceWith('docker', expect.any(Array));
  });

  it('returns just the current access token and the checked Docker socket', async () => {
    execute.mockReturnValue(JSON.stringify({
      claudeAiOauth: { accessToken: 'short-lived', expiresAt: Date.now() + 60_000, refreshToken: 'private' },
    }));
    await expect(readClaudeLogin()).resolves.toEqual({ token: 'short-lived', endpoint: 'unix:///local.sock' });
    expect(execute).toHaveBeenCalledExactlyOnceWith('/usr/bin/security', [
      'find-generic-password', '-a', 'tester', '-s', 'Claude Code-credentials', '-w',
    ]);
  });

  it('rejects expired or multiline tokens and hides parse and Keychain errors', async () => {
    execute.mockReturnValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'expired', expiresAt: 1 } }))
      .mockReturnValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'x\nextra', expiresAt: Date.now() + 60_000 } }))
      .mockReturnValueOnce('sensitive malformed record')
      .mockImplementationOnce(() => { throw new Error('sensitive subprocess output'); });
    for (let i = 0; i < 4; i++) {
      await expect(readClaudeLogin()).rejects.toThrow(/^Claude Code authentication required\..*CLAUDE_CODE_OAUTH_TOKEN\.$/);
    }
  });
});
