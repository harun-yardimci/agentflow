import * as React from 'react';

import { cn } from '../../lib/utils';
import { CardEdgeRail } from '../factory/StreamKineticGlyph';

export interface DrawerProps {
  accentRgb?: [number, number, number];
  children: React.ReactNode;
  className?: string;
  closeOnEscape?: boolean;
  closeOnOverlayClick?: boolean;
  description?: React.ReactNode;
  eyebrow?: React.ReactNode;
  footer?: React.ReactNode;
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  overlayClassName?: string;
  side?: 'left' | 'right';
  title?: React.ReactNode;
  widthClassName?: string;
}

export function Drawer({
  accentRgb = [16, 185, 129],
  children,
  className,
  closeOnEscape = true,
  closeOnOverlayClick = true,
  description,
  eyebrow,
  footer,
  open,
  onOpenChange,
  overlayClassName,
  side = 'right',
  title,
  widthClassName,
}: DrawerProps): React.JSX.Element | null {
  const titleId = React.useId();
  const descriptionId = React.useId();

  const handleClose = React.useCallback(() => {
    onOpenChange?.(false);
  }, [onOpenChange]);

  React.useEffect(() => {
    if (!open || !closeOnEscape || typeof window === 'undefined') {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        handleClose();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeOnEscape, handleClose, open]);

  if (!open) {
    return null;
  }

  const sideClasses =
    side === 'left'
      ? 'mr-auto border-r border-white/[0.08] shadow-[28px_0_84px_rgba(0,0,0,0.88)]'
      : 'ml-auto border-l border-white/[0.08] shadow-[-28px_0_84px_rgba(0,0,0,0.88)]';

  return (
    <div
      className={cn('fixed inset-0 z-50 flex bg-black/68 backdrop-blur-[2px]', overlayClassName)}
      onClick={
        closeOnOverlayClick
          ? (event) => {
              if (event.target === event.currentTarget) {
                handleClose();
              }
            }
          : undefined
      }
      role="presentation"
    >
      <aside
        aria-describedby={description ? descriptionId : undefined}
        aria-labelledby={title ? titleId : undefined}
        aria-modal="true"
        className={cn(
          'animate-slide-in font-ui flex h-full w-[440px] max-w-[94vw] flex-col overflow-hidden '
            + 'bg-[#040508]/98 backdrop-blur-2xl',
          sideClasses,
          widthClassName,
          className,
        )}
        role="dialog"
      >
        {(title || description || eyebrow) && (
          <header className="relative flex shrink-0 items-start justify-between gap-3 overflow-hidden border-b border-white/[0.07] bg-[#06070b] py-4 pr-5 pl-6">
            <CardEdgeRail rgb={accentRgb} steady />
            <div className="min-w-0">
              {eyebrow && (
                <div className="mb-1 flex items-center gap-2">
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{
                      backgroundColor: `rgb(${accentRgb.join(',')})`,
                      boxShadow: `0 0 8px rgba(${accentRgb.join(',')}, 0.8)`,
                    }}
                  />
                  <span className="font-mono text-[9.5px] font-semibold tracking-[0.18em] text-zinc-500 uppercase">
                    {eyebrow}
                  </span>
                </div>
              )}
              {title && (
                <h2 className="font-display text-base font-semibold text-white" id={titleId}>
                  {title}
                </h2>
              )}
              {description && (
                <p className="mt-1 truncate font-mono text-[11px] text-zinc-400" id={descriptionId}>
                  {description}
                </p>
              )}
            </div>

            <button
              aria-label="Close drawer"
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-400 transition hover:border-white/[0.2] hover:bg-white/[0.1] hover:text-white"
              onClick={handleClose}
              type="button"
            >
              <svg aria-hidden="true" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 16 16">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </header>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">{children}</div>

        {footer && (
          <footer className="shrink-0 border-t border-white/[0.07] bg-[#06070b] px-5 py-3.5">
            {footer}
          </footer>
        )}
      </aside>
    </div>
  );
}
