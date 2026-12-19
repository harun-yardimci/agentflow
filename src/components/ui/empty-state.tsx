import * as React from 'react';

import { cn } from '../../lib/utils';

export interface EmptyStateProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  action?: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  title: React.ReactNode;
}

export function EmptyState({
  action,
  className,
  description,
  icon,
  title,
  ...props
}: EmptyStateProps): React.JSX.Element {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-3 rounded-xl '
          + 'border border-dashed border-white/[0.09] bg-[#06070b] '
          + 'px-6 py-10 text-center',
        className,
      )}
      {...props}
    >
      {icon && (
        <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-amber-400/25 bg-amber-500/10 text-amber-300">
          {icon}
        </div>
      )}
      <h3 className="font-display text-sm font-semibold text-white">{title}</h3>
      {description && <p className="max-w-lg text-xs leading-relaxed text-zinc-400">{description}</p>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}
