import { useState } from 'react';
import { cn } from '@/lib/utils';
import type { Attachment } from '@/types';
import * as api from '@/lib/api';

interface AttachmentChipProps {
  attachment: Attachment;
  onDelete?: (id: string) => void;
  className?: string;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function mimeIcon(mime: string): string {
  if (mime.startsWith('image/')) return 'img';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('text/') || mime.includes('json') || mime.includes('javascript') || mime.includes('typescript')) return 'txt';
  return 'file';
}

function isImage(mime: string): boolean {
  return mime.startsWith('image/');
}

export function AttachmentChip({ attachment, onDelete, className }: AttachmentChipProps) {
  const [showPreview, setShowPreview] = useState(false);
  const url = api.getAttachmentUrl(attachment.id);
  const icon = mimeIcon(attachment.mimeType);

  const handleClick = () => {
    if (isImage(attachment.mimeType)) {
      setShowPreview(true);
    } else {
      window.open(url, '_blank', 'noopener');
    }
  };

  return (
    <>
      <div
        className={cn(
          'group inline-flex items-center gap-1.5 rounded-lg border border-white/[0.09] bg-[#08090e] px-2.5 py-1 text-xs transition-colors hover:border-white/[0.2]',
          className,
        )}
      >
        <span className="font-mono text-[9px] font-bold uppercase text-zinc-500">{icon}</span>
        <button
          type="button"
          onClick={handleClick}
          className="max-w-[140px] cursor-pointer truncate text-zinc-300 transition-colors hover:text-amber-300"
          title={attachment.originalName}
        >
          {attachment.originalName}
        </button>
        <span className="font-mono text-[9px] text-zinc-500">{formatSize(attachment.sizeBytes)}</span>
        {onDelete && (
          <button
            type="button"
            onClick={() => onDelete(attachment.id)}
            className="ml-0.5 cursor-pointer text-zinc-500 opacity-0 transition-opacity hover:text-rose-400 group-hover:opacity-100"
            title="Remove"
          >
            <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
      </div>

      {/* Image preview modal */}
      {showPreview && (
        <div
          className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-md"
          onClick={() => setShowPreview(false)}
          onKeyDown={(e) => { if (e.key === 'Escape') setShowPreview(false); }}
          role="dialog"
          aria-modal="true"
        >
          <button
            aria-label="Close image preview"
            type="button"
            onClick={() => setShowPreview(false)}
            className="absolute right-5 top-5 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-white/[0.12] bg-[#08090e]/90 text-zinc-300 transition hover:border-white/[0.25] hover:text-white"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
          <img
            src={url}
            alt={attachment.originalName}
            className="max-h-[85vh] max-w-[90vw] rounded-2xl border border-white/[0.1] object-contain shadow-[0_24px_80px_rgba(0,0,0,0.9)]"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </>
  );
}

/** Chip for staged (not yet uploaded) files */
interface StagedFileChipProps {
  file: File;
  onRemove: () => void;
}

export function StagedFileChip({ file, onRemove }: StagedFileChipProps) {
  const icon = mimeIcon(file.type);

  return (
    <div className="group inline-flex items-center gap-1.5 rounded-lg border border-dashed border-amber-400/35 bg-amber-500/[0.08] px-2.5 py-1 text-xs">
      <span className="font-mono text-[9px] font-bold uppercase text-amber-300/70">{icon}</span>
      <span className="max-w-[140px] truncate text-zinc-200" title={file.name}>
        {file.name}
      </span>
      <span className="font-mono text-[9px] text-zinc-500">{formatSize(file.size)}</span>
      <button
        type="button"
        onClick={onRemove}
        className="ml-0.5 cursor-pointer text-zinc-400 hover:text-rose-400"
        title="Remove"
      >
        <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
}
