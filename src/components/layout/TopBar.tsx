import type { PageId } from '@/types';
import { Badge, Button, StatusDot } from '@/components/ui';
import { cn } from '@/lib/utils';

interface TopBarProps {
  page: PageId;
  setPage: (page: PageId) => void;
  pendingCount: number;
}

const NAV_ITEMS: { id: PageId; label: string; shortLabel: string }[] = [
  { id: 'pipelines', label: 'Factories', shortLabel: 'Factory' },
  { id: 'blueprints', label: 'Blueprints', shortLabel: 'Blueprints' },
  { id: 'agents', label: 'Crew', shortLabel: 'Crew' },
  { id: 'models', label: 'Model Config', shortLabel: 'Models' },
  { id: 'settings', label: 'Settings', shortLabel: 'Settings' },
];

export function TopBar({ page, setPage, pendingCount }: TopBarProps) {
  return (
    <header className="relative z-30 flex h-12 shrink-0 items-center gap-3 border-b border-white/[0.06] bg-[#020204]/95 px-3 backdrop-blur-xl sm:px-5">
      <div className="flex items-center gap-2.5">
        <span
          aria-hidden="true"
          className="flex h-7 w-7 items-center justify-center rounded-full border border-amber-400/45 bg-amber-500/15 text-amber-300 shadow-[0_0_16px_rgba(245,158,11,0.28)]"
        >
          <svg className="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24">
            <path d="M13 2L3 14h8l-1 8 11-12h-8l0-8z" />
          </svg>
        </span>
        <span className="font-display text-xs font-semibold tracking-[0.14em] text-white uppercase">
          AgentFlow
        </span>
        <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[9px] font-semibold text-emerald-300">
          3.0
        </span>
      </div>

      <nav aria-label="Main navigation" className="min-w-0 flex-1 overflow-x-auto">
        <ul className="flex min-w-max items-center gap-1">
          {NAV_ITEMS.map((item) => {
            const isActive = page === item.id;

            return (
              <li key={item.id}>
                <Button
                  aria-current={isActive ? 'page' : undefined}
                  className={cn(
                    'h-8 rounded-full px-3 font-ui text-xs transition sm:px-3.5',
                    isActive
                      ? 'border border-white/14 bg-white/[0.09] text-white shadow-[0_0_18px_rgba(255,255,255,0.05)]'
                      : 'border border-transparent text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100',
                  )}
                  onClick={() => setPage(item.id)}
                  size="sm"
                  variant={isActive ? 'secondary' : 'ghost'}
                >
                  <span className="hidden sm:inline">{item.label}</span>
                  <span className="sm:hidden">{item.shortLabel}</span>
                  {item.id === 'pipelines' && pendingCount > 0 && (
                    <Badge size="sm" tone="warning">
                      {pendingCount}
                    </Badge>
                  )}
                </Button>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="ml-auto flex items-center gap-2.5">
        {pendingCount > 0 && (
          <Badge className="hidden sm:inline-flex" tone="warning">
            {pendingCount} pending
          </Badge>
        )}
        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/[0.08] px-2.5 py-1 font-mono text-[10px] text-emerald-300">
          <StatusDot size="sm" tone="success" />
          online
        </span>
      </div>
    </header>
  );
}
