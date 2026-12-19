import { useState, useRef, useEffect, useCallback } from 'react';
import { cn } from '@/lib/utils';
import * as api from '@/lib/api';
import type { DirEntry } from '@/lib/api';
import { Button, Input } from '@/components/ui';

interface DirectoryPickerProps {
  value: string;
  onChange: (path: string) => void;
  placeholder?: string;
}

export function DirectoryPicker({ value, onChange, placeholder = '/path/to/project' }: DirectoryPickerProps) {
  const [showBrowser, setShowBrowser] = useState(false);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [currentDir, setCurrentDir] = useState('');
  const [parentDir, setParentDir] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [valid, setValid] = useState<boolean | null>(null);
  const [validating, setValidating] = useState(false);
  const validateTimer = useRef<ReturnType<typeof setTimeout>>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Close browser on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setShowBrowser(false);
      }
    }
    if (showBrowser) {
      document.addEventListener('mousedown', handleClick);
      return () => document.removeEventListener('mousedown', handleClick);
    }
  }, [showBrowser]);

  // Debounced validation
  useEffect(() => {
    if (validateTimer.current) clearTimeout(validateTimer.current);
    if (!value.trim()) {
      setValid(null);
      return;
    }
    setValidating(true);
    validateTimer.current = setTimeout(async () => {
      try {
        const result = await api.validateDirectory(value);
        setValid(result.valid);
      } catch {
        setValid(false);
      } finally {
        setValidating(false);
      }
    }, 500);
    return () => {
      if (validateTimer.current) clearTimeout(validateTimer.current);
    };
  }, [value]);

  const browse = useCallback(async (dir?: string) => {
    setLoading(true);
    try {
      const result = await api.browseDirectory(dir);
      setEntries(result.entries);
      setCurrentDir(result.current);
      setParentDir(result.parent);
    } catch {
      // ignore browse errors
    } finally {
      setLoading(false);
    }
  }, []);

  const handleOpenBrowser = useCallback(() => {
    setShowBrowser(true);
    browse(value.trim() || undefined);
  }, [browse, value]);

  const handleSelect = useCallback((path: string) => {
    onChange(path);
    setShowBrowser(false);
  }, [onChange]);

  return (
    <div ref={containerRef} className="relative">
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1">
          <Input
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="pr-7"
          />
          {/* Validation indicator */}
          {value.trim() && (
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2">
              {validating ? (
                <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-zinc-500 border-t-transparent" />
              ) : valid === true ? (
                <svg aria-label="Valid directory" className="h-3.5 w-3.5 text-emerald-400" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 16 16">
                  <path d="M3.5 8.5l3 3 6-7" />
                </svg>
              ) : valid === false ? (
                <svg aria-label="Invalid directory" className="h-3.5 w-3.5 text-rose-400" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="2" viewBox="0 0 16 16">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              ) : null}
            </span>
          )}
        </div>
        <Button
          type="button"
          onClick={handleOpenBrowser}
          variant="secondary"
          size="md"
          className="shrink-0"
        >
          Browse
        </Button>
      </div>

      {/* Directory browser dropdown */}
      {showBrowser && (
        <div className="absolute left-0 right-0 top-full z-50 mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-white/[0.1] bg-[#07080d]/98 shadow-[0_24px_64px_rgba(0,0,0,0.88)] backdrop-blur-2xl">
          {/* Current path */}
          <div className="sticky top-0 flex items-center gap-2 border-b border-white/[0.07] bg-[#050609] px-3 py-2">
            <span className="flex-1 truncate font-mono text-[10px] text-zinc-400">
              {currentDir}
            </span>
            <button
              type="button"
              onClick={() => handleSelect(currentDir)}
              className="shrink-0 cursor-pointer rounded-full bg-amber-500 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-black transition hover:bg-amber-400"
            >
              Select
            </button>
          </div>

          {loading ? (
            <div className="flex items-center justify-center py-6">
              <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-amber-400 border-t-transparent" />
            </div>
          ) : (
            <div className="py-1">
              {/* Parent directory */}
              {parentDir && (
                <button
                  type="button"
                  onClick={() => browse(parentDir)}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
                >
                  <svg aria-hidden="true" className="h-3.5 w-3.5 text-zinc-500" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" viewBox="0 0 16 16">
                    <path d="M10 4L6 8l4 4" />
                  </svg>
                  <span>..</span>
                </button>
              )}

              {/* Directory entries */}
              {entries.length === 0 ? (
                <div className="px-3 py-3 text-center font-mono text-[10px] text-zinc-500">
                  No subdirectories
                </div>
              ) : (
                entries.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => browse(entry.path)}
                    onDoubleClick={() => handleSelect(entry.path)}
                    className={cn(
                      'flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left font-mono text-[11px] transition-colors hover:bg-white/[0.06] hover:text-white',
                      'text-zinc-300',
                    )}
                  >
                    <svg aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-amber-400/80" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" viewBox="0 0 16 16">
                      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5Z" />
                    </svg>
                    <span className="truncate">{entry.name}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
