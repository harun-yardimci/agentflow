import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '../../lib/utils';

const BADGE_TONE_CLASSES = {
  accent: 'border-amber-400/35 bg-amber-500/12 text-amber-300',
  error: 'border-rose-500/35 bg-rose-500/12 text-rose-300',
  info: 'border-sky-400/35 bg-sky-500/12 text-sky-300',
  neutral: 'border-white/[0.1] bg-white/[0.05] text-text-secondary',
  success: 'border-emerald-400/35 bg-emerald-500/12 text-emerald-300',
  violet: 'border-violet-400/35 bg-violet-500/12 text-violet-300',
  warning: 'border-amber-400/35 bg-amber-500/12 text-amber-300',
} as const;

type BadgeTone = keyof typeof BADGE_TONE_CLASSES;

function isBadgeTone(value: string): value is BadgeTone {
  return value in BADGE_TONE_CLASSES;
}

export const badgeVariants = cva(
  'inline-flex items-center gap-1 whitespace-nowrap rounded-full border font-mono font-medium '
    + 'tracking-wide uppercase',
  {
    variants: {
      size: {
        md: 'px-2 py-1 text-[10px]',
        sm: 'px-1.5 py-0.5 text-[9px]',
      },
      tone: BADGE_TONE_CLASSES,
    },
    defaultVariants: {
      size: 'md',
      tone: 'neutral',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    Omit<VariantProps<typeof badgeVariants>, 'tone'> {
  tone?: BadgeTone | string;
}

export function Badge({ className, size, tone = 'neutral', ...props }: BadgeProps) {
  const normalizedTone = isBadgeTone(tone) ? tone : 'neutral';

  return (
    <span
      className={cn(badgeVariants({ size, tone: normalizedTone }), className)}
      {...props}
    />
  );
}
