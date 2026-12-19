import * as React from 'react';

import { cn } from '../../lib/utils';

export interface ToggleSwitchProps {
  checked: boolean;
  disabled?: boolean;
  label?: string;
  onChange: () => void;
}

export function ToggleSwitch({
  checked,
  disabled,
  label,
  onChange,
}: ToggleSwitchProps): React.JSX.Element {
  return (
    <button
      aria-checked={checked}
      aria-label={label}
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-all duration-200 ease-in-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/50',
        checked
          ? 'border-emerald-400/70 bg-emerald-500/20 shadow-[0_0_14px_rgba(16,185,129,0.22)]'
          : 'border-white/[0.12] bg-[#06070b] hover:border-white/[0.22]',
        disabled && 'cursor-not-allowed opacity-50',
      )}
      disabled={disabled}
      onClick={onChange}
      role="switch"
      type="button"
    >
      <span
        className={cn(
          'pointer-events-none inline-block h-4 w-4 rounded-full shadow-md ring-0 transition-transform duration-200 ease-in-out',
          checked
            ? 'translate-x-[22px] bg-emerald-400 shadow-[0_0_10px_#10b981]'
            : 'translate-x-[3px] bg-zinc-500',
        )}
      />
    </button>
  );
}
