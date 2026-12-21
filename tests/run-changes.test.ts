import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { committedChanges } from '../server/engine/run-changes.js';

it('reports per-attempt changes without including uncommitted files or inventing binary line counts', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'af-changes-'));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    writeFileSync(join(cwd, 'a file'), 'old\n');
    git('add', '.');
    git('commit', '-qm', 'Initial');
    const sha = git('rev-parse', 'HEAD');
    writeFileSync(join(cwd, 'a file'), 'one\ntwo\n');
    writeFileSync(join(cwd, 'binary'), Buffer.from([0, 1, 2]));
    git('add', '.');
    git('commit', '-qm', 'Delta');
    writeFileSync(join(cwd, 'a file'), 'later\n');
    expect(committedChanges(cwd, sha)).toEqual([
      { path: 'a file', added: 2, removed: 1 },
      { path: 'binary', added: null, removed: null },
    ]);
    expect(committedChanges(cwd, null)).toEqual([]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
