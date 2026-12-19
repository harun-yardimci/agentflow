import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '../../lib/utils';

export const buttonVariants = cva(
  'inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg '
    + 'border font-mono font-medium transition-all duration-150 '
    + 'focus-visible:outline-none focus-visible:ring-2 '
    + 'focus-visible:ring-amber-400/40 disabled:cursor-not-allowed '
    + 'disabled:opacity-45',
  {
    variants: {
      variant: {
        primary:
          'border-accent-orange/80 bg-accent-orange text-black font-semibold '
          + 'shadow-[0_0_20px_rgba(245,158,11,0.18)] hover:bg-amber-400',
        secondary:
          'border-white/[0.1] bg-white/[0.04] text-zinc-200 '
          + 'hover:border-white/[0.22] hover:bg-white/[0.08] hover:text-white',
        ghost:
          'border-transparent bg-transparent text-zinc-400 '
          + 'hover:border-white/[0.08] hover:bg-white/[0.05] '
          + 'hover:text-white',
        danger:
          'border-rose-500/35 bg-rose-500/12 text-accent-red '
          + 'hover:border-rose-400/60 hover:bg-rose-500/20 hover:text-rose-200',
      },
      size: {
        sm: 'h-8 px-3 text-[11px]',
        md: 'h-9 px-4 text-xs',
        lg: 'h-10 px-5 text-sm',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, size, variant, type, ...props }, ref) => {
    return (
      <button
        className={cn(buttonVariants({ variant, size }), className)}
        ref={ref}
        type={type ?? 'button'}
        {...props}
      />
    );
  },
);

Button.displayName = 'Button';
