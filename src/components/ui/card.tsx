import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '../../lib/utils';

const CARD_STATUS_TONE_CLASSES = {
  active: 'border-l-status-active',
  error: 'border-l-status-error',
  idle: 'border-l-status-idle',
  success: 'border-l-status-success',
  warning: 'border-l-status-warning',
} as const;

export type CardStatusTone = keyof typeof CARD_STATUS_TONE_CLASSES;

export const cardVariants = cva(
  'rounded-xl border border-white/[0.08] bg-[#08090d]/95 text-text-primary '
    + 'shadow-[0_12px_32px_rgba(0,0,0,0.62)] backdrop-blur-md',
  {
    variants: {
      variant: {
        default: '',
        interactive:
          'cursor-pointer transition-colors duration-150 '
          + 'hover:border-white/[0.2] hover:bg-[#0d0f16]',
        'status-bordered': 'border-l-2',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

function isCardStatusTone(value: string): value is CardStatusTone {
  return value in CARD_STATUS_TONE_CLASSES;
}

export interface CardProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof cardVariants> {
  statusTone?: CardStatusTone | string;
}

export function Card({
  className,
  statusTone = 'idle',
  variant,
  ...props
}: CardProps): React.JSX.Element {
  const normalizedTone = isCardStatusTone(statusTone) ? statusTone : 'idle';

  return (
    <div
      className={cn(
        cardVariants({ variant }),
        variant === 'status-bordered' && CARD_STATUS_TONE_CLASSES[normalizedTone],
        className,
      )}
      {...props}
    />
  );
}

export interface CardHeaderProps extends React.HTMLAttributes<HTMLDivElement> {}

export function CardHeader({ className, ...props }: CardHeaderProps): React.JSX.Element {
  return <div className={cn('border-b border-white/[0.06] px-4 py-3', className)} {...props} />;
}

export interface CardBodyProps extends React.HTMLAttributes<HTMLDivElement> {}

export function CardBody({ className, ...props }: CardBodyProps): React.JSX.Element {
  return <div className={cn('px-4 py-3', className)} {...props} />;
}

export interface CardFooterProps extends React.HTMLAttributes<HTMLDivElement> {}

export function CardFooter({ className, ...props }: CardFooterProps): React.JSX.Element {
  return <div className={cn('border-t border-white/[0.06] px-4 py-3', className)} {...props} />;
}
