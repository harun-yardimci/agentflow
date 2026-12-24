import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { getDb } from '../db/connection.js';
import { createVerificationGate, listPipelineGates, type GateType } from '../engine/verification-runner.js';
import { getGitRoot } from '../engine/worktree-manager.js';

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

const LOCKFILES: Array<[string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

// Real test suites and builds routinely outlast the two-minute gate default.
const DETECTED_GATE_TIMEOUT_MS = 600_000;

export interface WorkspaceSnapshot {
  exists: boolean;
  topLevelEntries: string[];
  packageName: string | null;
  scripts: Record<string, string>;
  recentCommits: string[];
  /** Derived from the lockfile. Absent means npm. */
  packageManager?: PackageManager;
  /** Path from the git root when the project is a subfolder of the repository. */
  subfolder?: string;
  /** A subfolder with its own node_modules: task worktrees only get the root's, so its scripts cannot run there. */
  unlinkedModules?: boolean;
}

export interface PlannedGateProposal {
  name: string;
  gateType: GateType;
  command: string;
  stageIndex: number | null;
  required: boolean;
  timeoutMs?: number;
}

/** Inspect local repo files, package.json scripts, and recent git history so planners are repo-aware. */
export function inspectWorkspaceSnapshot(workingDir: string): WorkspaceSnapshot {
  if (!workingDir || !existsSync(workingDir)) {
    return { exists: false, topLevelEntries: [], packageName: null, scripts: {}, recentCommits: [] };
  }

  let topLevelEntries: string[] = [];
  try {
    topLevelEntries = readdirSync(workingDir)
      .filter((name) => !name.startsWith('.') && name !== 'node_modules')
      .slice(0, 40);
  } catch { /* ignore */ }

  let packageName: string | null = null;
  let scripts: Record<string, string> = {};
  const pkgPath = join(workingDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
        name?: unknown;
        scripts?: unknown;
      };
      if (typeof pkg.name === 'string') packageName = pkg.name;
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        scripts = Object.fromEntries(
          Object.entries(pkg.scripts as Record<string, unknown>)
            .filter(([, v]) => typeof v === 'string')
            .map(([k, v]) => [k, v as string]),
        );
      }
    } catch { /* ignore */ }
  }

  let recentCommits: string[] = [];
  try {
    const out = execFileSync('git', ['log', '-n', '5', '--oneline'], {
      cwd: workingDir,
      stdio: 'pipe',
    }).toString().trim();
    if (out) recentCommits = out.split('\n').filter(Boolean);
  } catch { /* not a git repo or no commits yet */ }

  const packageManager = LOCKFILES.find(([file]) => existsSync(join(workingDir, file)))?.[1] ?? 'npm';
  const realDir = realpathSync(workingDir);
  const subfolder = relative(realpathSync(getGitRoot(workingDir)), realDir);

  return {
    exists: true, topLevelEntries, packageName, scripts, recentCommits, packageManager,
    ...(subfolder ? { subfolder, unlinkedModules: existsSync(join(workingDir, 'node_modules')) } : {}),
  };
}

/** A script that always fails (npm init's placeholder) or never exits cannot be a gate. */
function isRunnableScript(script: string | undefined): boolean {
  if (!script?.trim()) return false;
  if (/\bnodemon\b/.test(script)) return false;
  // These watch by default when CI is not set.
  if (/\b(react-scripts|ng) test\b/.test(script)) return /--(watchAll|watch)=false|--no-watch\b|\bCI=(1|true)\b/.test(script);
  return !/no test specified/i.test(script) && !/(^|\s)--watch(All)?(=true)?(\s|$)|\b(tsc|jest|mocha|vitest) (-w|watch)\b/.test(script);
}

function isSandboxEnabled(): boolean {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = 'sandbox_enabled'")
    .get() as { value: string } | undefined;
  return row?.value === 'true';
}

/** Inspect package.json scripts to recommend concrete, runnable verification gates. */
export function detectRecommendedGatesFromSnapshot(snapshot: WorkspaceSnapshot): PlannedGateProposal[] {
  if (snapshot.unlinkedModules) return [];
  // The sandbox image has no pnpm or bun, and npm runs the same scripts.
  const pm = isSandboxEnabled() ? 'npm' : snapshot.packageManager ?? 'npm';
  // Gates start in the worktree root, or in the subfolder itself when a task runs without a worktree.
  const prefix = snapshot.subfolder ? `cd './${snapshot.subfolder.replaceAll("'", "'\\''")}' 2>/dev/null; ` : '';
  const candidates: Array<[script: string, name: string]> = [
    ['typecheck', 'TypeScript Check'],
    ['lint', 'Lint Check'],
    ['test', 'Automated Tests'],
    ['build', 'Production Build'],
  ];
  return candidates
    .filter(([script]) => isRunnableScript(snapshot.scripts[script]))
    .map(([script, name]) => ({
      name,
      gateType: 'command',
      command: prefix + (script === 'test' && pm === 'npm' ? 'npm test' : `${pm} run ${script}`),
      stageIndex: null,
      required: true,
      timeoutMs: DETECTED_GATE_TIMEOUT_MS,
    }));
}

/** Add proposals the pipeline does not have yet, compared by gate type and command. */
export function addMissingGates(pipelineId: string, proposals: PlannedGateProposal[]): number {
  const existing = listPipelineGates(pipelineId);
  const existingKeys = new Set(existing.map((g) => `${g.gateType}::${g.command.trim().toLowerCase()}`));
  let added = 0;
  for (const prop of proposals) {
    const key = `${prop.gateType}::${prop.command.trim().toLowerCase()}`;
    if (existingKeys.has(key)) continue;
    createVerificationGate({
      pipelineId,
      name: prop.name,
      gateType: prop.gateType,
      command: prop.command,
      stageIndex: prop.stageIndex,
      required: prop.required,
      timeoutMs: prop.timeoutMs,
      sortOrder: existing.length + added,
    });
    existingKeys.add(key);
    added++;
  }
  return added;
}

/** Detect the project's own checks and add the ones this pipeline does not have yet. */
export function addDetectedGates(pipelineId: string, workingDir: string): number {
  return addMissingGates(pipelineId, detectRecommendedGatesFromSnapshot(inspectWorkspaceSnapshot(workingDir)));
}

/** Nobody reads the diff outside supervised mode, so those pipelines start with an independent review. */
export function addDefaultReviewGate(pipelineId: string, autonomyMode: string): number {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = 'auto_review_gate'")
    .get() as { value: string } | undefined;
  const existing = listPipelineGates(pipelineId);
  if (autonomyMode === 'supervised' || row?.value === 'false' || existing.some((g) => g.gateType === 'ai_review')) return 0;
  createVerificationGate({ pipelineId, name: 'AI Review', gateType: 'ai_review', sortOrder: existing.length });
  return 1;
}

export function isAutoGatesEnabled(): boolean {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = 'auto_verification_gates'")
    .get() as { value: string } | undefined;
  return row?.value !== 'false';
}
