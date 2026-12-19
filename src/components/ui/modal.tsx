import * as React from 'react';

import { cn } from '../../lib/utils';
import { CardEdgeRail } from '../factory/StreamKineticGlyph';

export interface ModalProps {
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
  title?: React.ReactNode;
}

export function Modal({
  accentRgb = [245, 158, 11],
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
  title,
}: ModalProps): React.JSX.Element | null {
  const titleId = React.useId();
  const descriptionId = React.useId();
  const dialogRef = React.useRef<HTMLElement>(null);

  const handleClose = React.useCallback(() => {
    onOpenChange?.(false);
  }, [onOpenChange]);

  React.useEffect(() => {
    if (!open || typeof document === 'undefined') {
      return;
    }
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => {
      previousFocus?.focus?.();
    };
  }, [open]);

  React.useEffect(() => {
    if (!open || !closeOnEscape || typeof window === 'undefined') {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        const dialogs = document.querySelectorAll('[role="dialog"]');
        const topmost = dialogs[dialogs.length - 1];
        if (topmost && dialogRef.current && topmost !== dialogRef.current) {
          return;
        }
        event.stopPropagation();
        handleClose();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeOnEscape, handleClose, open]);

  if (!open) {
    return null;
  }

  return (
    <div
      className={cn(
        'animate-fade-in fixed inset-0 z-50 flex items-center justify-center '
          + 'bg-black/78 p-4 backdrop-blur-md',
        overlayClassName,
      )}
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
      <section
        aria-describedby={description ? descriptionId : undefined}
        aria-labelledby={title ? titleId : undefined}
        aria-modal="true"
        className={cn(
          'font-ui relative flex max-h-[90vh] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl '
            + 'border border-white/[0.12] bg-[#040508] shadow-[0_28px_90px_rgba(0,0,0,0.95)] outline-none',
          className,
        )}
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        {(title || description || eyebrow || onOpenChange) && (
          <header className="relative shrink-0 overflow-hidden border-b border-white/[0.07] bg-[#06070b] py-4 pr-5 pl-6">
            <CardEdgeRail rgb={accentRgb} steady />
            <div className="flex items-start justify-between gap-4">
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
                  <p className="mt-1 text-xs leading-relaxed text-zinc-400" id={descriptionId}>
                    {description}
                  </p>
                )}
              </div>

              {onOpenChange && (
                <button
                  aria-label="Close dialog"
                  className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-400 transition hover:border-white/[0.2] hover:bg-white/[0.1] hover:text-white"
                  onClick={handleClose}
                  type="button"
                >
                  <svg aria-hidden="true" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 16 16">
                    <path d="M4 4l8 8M12 4l-8 8" />
                  </svg>
                </button>
              )}
            </div>
          </header>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto bg-[#040508] px-6 py-5">{children}</div>

        {footer && (
          <footer className="shrink-0 border-t border-white/[0.07] bg-[#06070b] px-6 py-3.5">
            {footer}
          </footer>
        )}
      </section>
    </div>
  );
}
