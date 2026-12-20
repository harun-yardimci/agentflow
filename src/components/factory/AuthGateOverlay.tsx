import { useEffect, useState, type JSX, type ReactNode } from 'react';
import * as api from '@/lib/api';
import { Button, Input } from '@/components/ui';

interface AuthGateOverlayProps {
  children: ReactNode;
}

/**
 * Transparent on local loopback when remote auth is disabled;
 * displays a sleek Obsidian API Token sign-in screen when Remote Server Auth is active.
 */
export function AuthGateOverlay({ children }: AuthGateOverlayProps): JSX.Element {
  const [checking, setChecking] = useState(true);
  const [authRequired, setAuthRequired] = useState(false);
  const [authenticated, setAuthenticated] = useState(true);
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .fetchAuthStatus()
      .then((st) => {
        if (cancelled) return;
        setAuthRequired(st.authRequired);
        setAuthenticated(st.authenticated);
      })
      .catch(() => {
        // Offline / unit-test fallback: allow app shell to render its own connection UI
        if (!cancelled) {
          setAuthRequired(false);
          setAuthenticated(true);
        }
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onAuthRequired = () => {
      setAuthRequired(true);
      setAuthenticated(false);
    };
    window.addEventListener(api.AUTH_REQUIRED_EVENT, onAuthRequired);
    return () => window.removeEventListener(api.AUTH_REQUIRED_EVENT, onAuthRequired);
  }, []);

  if (checking) {
    return (
      <div className="reactor-void flex h-screen items-center justify-center">
        <span className="font-mono text-xs tracking-widest text-zinc-400 uppercase">
          Verifying AgentFlow Session...
        </span>
      </div>
    );
  }

  if (authRequired && !authenticated) {
    const handleLogin = async () => {
      if (!token.trim()) return;
      setSubmitting(true);
      setError(null);
      try {
        await api.loginWithApiToken(token.trim());
        setAuthenticated(true);
        setToken('');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Invalid API token');
      } finally {
        setSubmitting(false);
      }
    };

    return (
      <div className="reactor-void flex h-screen items-center justify-center p-6">
        <div className="reactor-card w-full max-w-md space-y-4 rounded-2xl border border-white/[0.1] p-6 shadow-2xl">
          <div>
            <div className="font-mono text-[10px] font-semibold tracking-[0.18em] text-emerald-400 uppercase">
              Remote Access Protected
            </div>
            <h1 className="font-display mt-1 text-lg font-semibold text-white">
              Sign in to AgentFlow
            </h1>
            <p className="mt-1 text-xs text-zinc-400">
              Enter your configured API token (<code className="font-mono text-zinc-200">AGENTFLOW_API_TOKEN</code> or rotated Settings token) to establish an encrypted HttpOnly session.
            </p>
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 font-mono text-xs text-rose-200">
              {error}
            </div>
          )}

          <div className="space-y-3">
            <Input
              aria-label="AgentFlow API Token"
              onChange={(e) => setToken(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && token.trim() && !submitting) {
                  void handleLogin();
                }
              }}
              placeholder="af_live_..."
              type="password"
              value={token}
            />
            <Button
              className="w-full"
              disabled={submitting || !token.trim()}
              onClick={() => void handleLogin()}
              variant="primary"
            >
              {submitting ? 'Authenticating...' : 'Unlock Factory Control'}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
