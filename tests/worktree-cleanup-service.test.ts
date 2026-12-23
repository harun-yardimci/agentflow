import { execSync } from 'child_process';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorktree } from '../server/engine/worktree-manager.js';
import { runWorktreeCleanup } from '../server/engine/worktree-cleanup-service.js';
import { createTestDb } from './helpers/test-db.js';

let db: Database.Database;
let repoDir: string;
let mainBranch: string;

vi.mock('../server/db/connection.js', () => ({
  getDb: () => db,
  closeDb: () => {
    db?.close();
  },
}));

function createTestRepo(): { mainBranch: string; repoDir: string } {
  const dir = join(
    tmpdir(),
    `agentflow-worktree-cleanup-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );
  mkdirSync(dir, { recursive: true });
  execSync('git init', { cwd: dir, stdio: 'pipe' });
  execSync('git config user.email "test@test.com"', {
    cwd: dir,
    stdio: 'pipe',
  });
  execSync('git config user.name "Test"', { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'README.md'), '# Test Project\n');
  execSync('git add -A && git commit -m "initial"', {
    cwd: dir,
    stdio: 'pipe',
  });
  const defaultBranch = execSync('git branch --show-current', {
    cwd: dir,
    stdio: 'pipe',
  }).toString().trim();

  return {
    mainBranch: defaultBranch || 'main',
    repoDir: dir,
  };
}

function archivedDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function branchExists(branch: string): boolean {
  const output = execSync(`git branch --list "${branch}"`, {
    cwd: repoDir,
    stdio: 'pipe',
  }).toString().trim();
  return output.length > 0;
}

function seedTask(taskId: string, worktreePath: string): void {
  db.prepare(
    `
      INSERT INTO pipelines (
        id, name, status, created, working_dir, git_branch
      ) VALUES (?, ?, ?, ?, ?, ?)
    `,
  ).run('p1', 'Pipeline', 'queued', '2026-03-28', repoDir, mainBranch);

  db.prepare(
    `
      INSERT INTO tasks (
        id, pipeline_id, name, agent_id, model, approval, status, stage, input,
        sort_order, archived_at, worktree_path, worktree_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  ).run(
    taskId,
    'p1',
    'Task 1',
    'a1',
    'claude:sonnet',
    'auto',
    'completed',
    0,
    '',
    0,
    archivedDaysAgo(11),
    worktreePath,
    'ready_for_review',
  );
}

describe('worktree cleanup service', () => {
  beforeEach(() => {
    db = createTestDb();
    const repo = createTestRepo();
    repoDir = repo.repoDir;
    mainBranch = repo.mainBranch;
  });

  afterEach(() => {
    db.close();
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('cleans archived merged worktrees while keeping the branch', async () => {
    const taskId = 't1';
    const worktree = createWorktree(taskId, repoDir);
    writeFileSync(join(worktree.path, 'feature.txt'), 'hello\n');
    execSync('git add -A && git commit -m "task branch change"', {
      cwd: worktree.path,
      stdio: 'pipe',
    });
    execSync(`git merge "task/${taskId}" --no-edit`, {
      cwd: repoDir,
      stdio: 'pipe',
    });

    seedTask(taskId, worktree.path);

    const result = await runWorktreeCleanup();
    const task = db.prepare(
      'SELECT worktree_path, worktree_status FROM tasks WHERE id = ?',
    ).get(taskId) as {
      worktree_path: string | null;
      worktree_status: string | null;
    };

    expect(result.cleaned).toBe(1);
    expect(result.blockedDirty).toBe(0);
    expect(task.worktree_path).toBeNull();
    expect(task.worktree_status).toBe('cleaned');
    expect(branchExists(`task/${taskId}`)).toBe(true);
    expect(existsSync(worktree.path)).toBe(false);
  });

  it('marks dirty merged worktrees as blocked instead of deleting them', async () => {
    const taskId = 't1';
    const worktree = createWorktree(taskId, repoDir);
    writeFileSync(join(worktree.path, 'feature.txt'), 'hello\n');
    execSync('git add -A && git commit -m "task branch change"', {
      cwd: worktree.path,
      stdio: 'pipe',
    });
    execSync(`git merge "task/${taskId}" --no-edit`, {
      cwd: repoDir,
      stdio: 'pipe',
    });
    writeFileSync(join(worktree.path, 'dirty.txt'), 'pending\n');

    seedTask(taskId, worktree.path);

    const result = await runWorktreeCleanup();
    const task = db.prepare(
      'SELECT worktree_path, worktree_status FROM tasks WHERE id = ?',
    ).get(taskId) as {
      worktree_path: string | null;
      worktree_status: string | null;
    };

    expect(result.cleaned).toBe(0);
    expect(result.blockedDirty).toBe(1);
    expect(task.worktree_path).toBe(worktree.path);
    expect(task.worktree_status).toBe('cleanup_blocked_dirty');
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('skips archived worktrees whose branches are not merged', async () => {
    const taskId = 't1';
    const worktree = createWorktree(taskId, repoDir);
    writeFileSync(join(worktree.path, 'feature.txt'), 'hello\n');
    execSync('git add -A && git commit -m "task branch change"', {
      cwd: worktree.path,
      stdio: 'pipe',
    });

    seedTask(taskId, worktree.path);

    const result = await runWorktreeCleanup();
    const task = db.prepare(
      'SELECT worktree_path, worktree_status FROM tasks WHERE id = ?',
    ).get(taskId) as {
      worktree_path: string | null;
      worktree_status: string | null;
    };

    expect(result.cleaned).toBe(0);
    expect(result.blockedDirty).toBe(0);
    expect(task.worktree_path).toBe(worktree.path);
    expect(task.worktree_status).toBe('ready_for_review');
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('cleans stale metadata when the worktree path is already missing', async () => {
    const taskId = 't1';
    const missingPath = join(repoDir, '.agentflow', 'worktrees', 'task-t1');

    seedTask(taskId, missingPath);

    const result = await runWorktreeCleanup();
    const task = db.prepare(
      'SELECT worktree_path, worktree_status FROM tasks WHERE id = ?',
    ).get(taskId) as {
      worktree_path: string | null;
      worktree_status: string | null;
    };

    expect(result.cleaned).toBe(0);
    expect(result.blockedDirty).toBe(0);
    expect(result.missingPathCleaned).toBe(1);
    expect(task.worktree_path).toBeNull();
    expect(task.worktree_status).toBe('cleaned_missing_path');
  });

  function completedCheckout(days = 2) {
    const tree = createWorktree('t1', repoDir);
    seedTask('t1', tree.path);
    db.exec("UPDATE tasks SET archived_at = NULL; UPDATE pipelines SET status = 'completed'");
    db.prepare(`INSERT INTO execution_runs (id, task_id, status, started_at, completed_at)
      VALUES ('r1', 't1', 'completed', ?, ?)`).run(archivedDaysAgo(3), archivedDaysAgo(days));
    return tree.path;
  }

  it('reclaims completed, merged checkouts without archiving or losing their refs', async () => {
    const path = completedCheckout();
    db.exec("UPDATE tasks SET worktree_status = 'merged'");
    expect((await runWorktreeCleanup()).cleaned).toBe(1);
    expect(existsSync(path)).toBe(false);
    expect(branchExists('task/t1')).toBe(true);
    expect(db.prepare('SELECT worktree_path, worktree_status, archived_at FROM tasks').get())
      .toEqual({ worktree_path: null, worktree_status: 'merged', archived_at: null });
    expect((await runWorktreeCleanup()).cleaned).toBe(0);
  });

  it('keeps recent completions, retries and active pipelines', async () => {
    const path = completedCheckout(0);
    expect((await runWorktreeCleanup()).tooRecent).toBe(1);
    db.prepare("UPDATE execution_runs SET completed_at = ?").run(archivedDaysAgo(3));
    db.exec("UPDATE pipelines SET status = 'running'");
    expect((await runWorktreeCleanup()).cleaned).toBe(0);
    db.exec("UPDATE pipelines SET status = 'completed'; UPDATE execution_runs SET status = 'running'");
    expect((await runWorktreeCleanup()).cleaned).toBe(0);
    db.exec("UPDATE execution_runs SET status = 'completed'");
    const pass = runWorktreeCleanup();
    db.exec("UPDATE tasks SET status = 'queued'");
    expect((await pass).cleaned).toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it('preserves ignored content, locked checkouts and detached HEADs', async () => {
    const path = completedCheckout();
    writeFileSync(join(repoDir, '.git', 'info', 'exclude'), 'personal.local\n');
    writeFileSync(join(path, 'personal.local'), 'keep');
    expect((await runWorktreeCleanup()).blockedDirty).toBe(1);
    rmSync(join(path, 'personal.local'));
    execSync('git worktree lock .', { cwd: path, stdio: 'pipe' });
    expect((await runWorktreeCleanup()).blocked).toBe(1);
    execSync('git worktree unlock . && git checkout --detach', { cwd: path, stdio: 'pipe' });
    expect((await runWorktreeCleanup()).cleaned).toBe(0);
    expect(existsSync(path)).toBe(true);
    expect(db.prepare('SELECT worktree_path FROM tasks').get()).toEqual({ worktree_path: path });
  });

  it('skips unmerged work, even for a completed pipeline', async () => {
    const path = completedCheckout();
    execSync('git commit --allow-empty -m pending', { cwd: path, stdio: 'pipe' });
    expect((await runWorktreeCleanup()).notMerged).toBe(1);
    expect(existsSync(path)).toBe(true);
  });

  it('leaves checkouts shared with spawned tasks intact', async () => {
    const path = completedCheckout();
    db.prepare(`INSERT INTO tasks
      (id, pipeline_id, name, agent_id, model, approval, status, stage, input, sort_order, worktree_path)
      VALUES ('child', 'p1', 'Follow-up', 'a1', 'claude:sonnet', 'auto', 'queued', 0, '', 1, ?)`).run(path);
    expect((await runWorktreeCleanup()).cleaned).toBe(0);
    expect(existsSync(path)).toBe(true);
  });
});
