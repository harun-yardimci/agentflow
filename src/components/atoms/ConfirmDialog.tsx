import { useEffect } from 'react';
import { Button } from '@/components/ui';
import { CardEdgeRail } from '@/components/factory/StreamKineticGlyph';

interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'primary';
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'danger',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onCancel]);

  const accentRgb: [number, number, number] =
    variant === 'danger' ? [244, 63, 94] : [245, 158, 11];

  return (
    <div
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/78 p-4 backdrop-blur-md"
      onClick={onCancel}
      role="presentation"
    >
      <div
        aria-modal="true"
        className="font-ui relative w-full max-w-[430px] overflow-hidden rounded-2xl border border-white/[0.1] bg-[#040508]/98 shadow-[0_28px_90px_rgba(0,0,0,0.92)] backdrop-blur-2xl"
        onClick={(e) => e.stopPropagation()}
        role="alertdialog"
      >
        <div className="relative overflow-hidden border-b border-white/[0.07] bg-[#06070b] py-4 pr-5 pl-6">
          <CardEdgeRail rgb={accentRgb} steady />
          <div className="flex items-center gap-2">
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{
                backgroundColor: `rgb(${accentRgb.join(',')})`,
                boxShadow: `0 0 8px rgba(${accentRgb.join(',')}, 0.85)`,
              }}
            />
            <span className="font-mono text-[9.5px] font-semibold tracking-[0.18em] text-zinc-500 uppercase">
              {variant === 'danger' ? 'Destructive Action' : 'Confirm Action'}
            </span>
          </div>
          <h2 className="font-display mt-1 text-base font-semibold text-white">
            {title}
          </h2>
        </div>

        <div className="px-6 py-5">
          <p className="text-xs leading-relaxed text-zinc-300">
            {message}
          </p>
        </div>

        <div className="flex justify-end gap-2 border-t border-white/[0.07] bg-[#06070b] px-6 py-3.5">
          <Button onClick={onCancel} size="sm" variant="ghost">
            {cancelLabel}
          </Button>
          <Button onClick={onConfirm} size="sm" variant={variant}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
