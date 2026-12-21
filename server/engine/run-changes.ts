import { execFileSync } from 'node:child_process';

/** Snapshot this attempt's commits before verification, cleanup or another retry changes HEAD. */
export function committedChanges(cwd: string, base: string | null) {
  if (!base || !/^[0-9a-f]{40,64}$/i.test(base)) return [];
  try {
    const raw = execFileSync('git', [
      'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', base, 'HEAD', '--',
    ], { cwd, encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024, stdio: 'pipe' });
    return raw.split('\0').filter(Boolean).map(line => {
      const [added, removed, ...path] = line.split('\t');
      return {
        path: path.join('\t'),
        added: added === '-' ? null : Number(added),
        removed: removed === '-' ? null : Number(removed),
      };
    });
  } catch {
    // A missing Git baseline must not invalidate a successful run.
    return [];
  }
}
