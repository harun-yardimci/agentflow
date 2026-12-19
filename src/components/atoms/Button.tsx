import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex cursor-pointer items-center justify-center rounded-lg border font-mono ' +
    'transition-all duration-150 focus-visible:outline-none ' +
    'focus-visible:ring-2 focus-visible:ring-amber-400/50 ' +
    'disabled:cursor-not-allowed disabled:opacity-45',
  {
    variants: {
      variant: {
        ghost:
          'border-white/[0.1] bg-white/[0.04] text-zinc-300 hover:border-white/[0.22] hover:bg-white/[0.08] hover:text-white',
        primary:
          'border-amber-400/70 bg-amber-500 font-semibold text-black hover:bg-amber-400',
        success:
          'border-emerald-500/45 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25',
        danger:
          'border-rose-500/35 bg-rose-500/12 text-rose-300 hover:border-rose-400/60 hover:bg-rose-500/20',
      },
      size: {
        default: 'px-4 py-2 text-xs',
        small: 'px-3 py-1.5 text-[11px]',
      },
    },
    defaultVariants: {
      variant: 'ghost',
      size: 'default',
    },
  }
);

interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export function Button({ className, variant, size, ...props }: ButtonProps) {
  return (
    <button className={cn(buttonVariants({ variant, size, className }))} {...props} />
  );
}
