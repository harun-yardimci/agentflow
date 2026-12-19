import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { upsertBlackboardEntry } from '../engine/director-service.js';

const execFileAsync = promisify(execFile);

const SAFE_REPO_NAME_RE = /^(?:[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const SAFE_BRANCH_RE = /^[a-zA-Z0-9._/-]+$/;

function isValidBranchName(branch: string): boolean {
  return (
    branch.length > 0
    && branch.length <= 200
    && SAFE_BRANCH_RE.test(branch)
    && !branch.startsWith('-')
    && !branch.startsWith('+')
    && !branch.includes('..')
  );
}

function sanitizeCiBranch(branch?: string | null): string {
  const trimmed = (branch ?? '').trim();
  return isValidBranchName(trimmed) ? trimmed : 'main';
}

export interface GitHubDeliveryStatus {
  pipelineId: string;
  ghInstalled: boolean;
  ghAuthenticated: boolean;
  hasOriginRemote: boolean;
  originUrl: string | null;
  ciWorkflowExists: boolean;
  defaultBranch: string;
}

export interface CiWorkflowResult {
  path: string;
  created: boolean;
  stack: 'node' | 'python' | 'rust' | 'go';
}

export interface ProvisionGitHubRepoResult {
  pipelineId: string;
  repoName: string;
  repoUrl: string | null;
  visibility: 'private' | 'public';
  ciCreated: boolean;
  pushed: boolean;
  summary: string;
}

function detectProjectStack(workingDir?: string, blueprintId?: string): 'node' | 'python' | 'rust' | 'go' {
  if (workingDir && existsSync(workingDir)) {
    if (existsSync(join(workingDir, 'Cargo.toml'))) return 'rust';
    if (existsSync(join(workingDir, 'go.mod'))) return 'go';
    if (
      existsSync(join(workingDir, 'pyproject.toml'))
      || existsSync(join(workingDir, 'requirements.txt'))
    ) {
      return 'python';
    }
    if (existsSync(join(workingDir, 'package.json'))) return 'node';
  }
  const lower = (blueprintId ?? '').toLowerCase();
  if (lower.includes('python')) return 'python';
  if (lower.includes('rust')) return 'rust';
  if (lower.includes('go')) return 'go';
  return 'node';
}

/** Generate a clean, least-privilege GitHub Actions CI workflow tailored to the repository stack */
export function buildCiWorkflowYaml(
  blueprintId?: string,
  workingDir?: string,
  defaultBranch?: string,
): { filename: string; stack: 'node' | 'python' | 'rust' | 'go'; yaml: string } {
  const stack = detectProjectStack(workingDir, blueprintId);
  const branch = sanitizeCiBranch(defaultBranch);

  if (stack === 'python') {
    return {
      filename: '.github/workflows/ci.yml',
      stack,
      yaml: `name: CI

on:
  push:
    branches: [${branch}]
  pull_request:
    branches: [${branch}]

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: '3.12'
      - name: Install dependencies
        run: |
          python -m pip install --upgrade pip
          if [ -f requirements.txt ]; then pip install -r requirements.txt; fi
          if [ -f pyproject.toml ]; then pip install -e ".[dev]" || pip install -e .; fi
      - name: Run tests
        run: pytest
`,
    };
  }

  if (stack === 'rust') {
    return {
      filename: '.github/workflows/ci.yml',
      stack,
      yaml: `name: CI

on:
  push:
    branches: [${branch}]
  pull_request:
    branches: [${branch}]

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
      - name: Check & test
        run: |
          cargo check --all-targets
          cargo test
`,
    };
  }

  if (stack === 'go') {
    return {
      filename: '.github/workflows/ci.yml',
      stack,
      yaml: `name: CI

on:
  push:
    branches: [${branch}]
  pull_request:
    branches: [${branch}]

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v5
        with:
          go-version: '1.23'
      - name: Build & test
        run: |
          go vet ./...
          go test ./...
`,
    };
  }

  // Default: Node.js / TypeScript (gracefully skips missing package.json or optional scripts)
  return {
    filename: '.github/workflows/ci.yml',
    stack: 'node',
    yaml: `name: CI

on:
  push:
    branches: [${branch}]
  pull_request:
    branches: [${branch}]

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - name: Install dependencies
        run: |
          if [ -f package-lock.json ]; then
            npm ci
          elif [ -f package.json ]; then
            npm install
          fi
      - name: Lint
        run: |
          if [ -f package.json ]; then npm run lint --if-present; fi
      - name: Test
        run: |
          if [ -f package.json ]; then npm test --if-present; fi
      - name: Build
        run: |
          if [ -f package.json ]; then npm run build --if-present; fi
`,
  };
}

/** Ensure `.github/workflows/ci.yml` exists inside a factory workspace */
export function ensureCiWorkflow(
  workingDir: string,
  blueprintId?: string,
  overwrite = false,
  defaultBranch?: string,
): CiWorkflowResult {
  const absRoot = resolve(workingDir);
  const { filename, stack, yaml } = buildCiWorkflowYaml(blueprintId, absRoot, defaultBranch);
  const dest = resolve(absRoot, filename);
  if (!dest.startsWith(absRoot + sep)) {
    throw new AppError(400, 'Invalid workflow destination path');
  }

  if (existsSync(dest) && !overwrite) {
    return { path: filename, created: false, stack };
  }

  mkdirSync(resolve(dest, '..'), { recursive: true });
  writeFileSync(dest, yaml, 'utf-8');
  return { path: filename, created: true, stack };
}

/** Inspect local `gh` CLI availability, authentication, git remote, and CI workflow status for a factory */
export async function getGitHubDeliveryStatus(pipelineId: string): Promise<GitHubDeliveryStatus> {
  const db = getDb();
  const row = db
    .prepare('SELECT id, working_dir, git_branch FROM pipelines WHERE id = ?')
    .get(pipelineId) as { id: string; working_dir: string; git_branch: string | null } | undefined;
  if (!row) throw new AppError(404, 'Pipeline not found');

  let ghInstalled = false;
  let ghAuthenticated = false;
  try {
    await execFileAsync('gh', ['--version'], { timeout: 3_000 });
    ghInstalled = true;
    await execFileAsync('gh', ['auth', 'status'], { timeout: 4_000 });
    ghAuthenticated = true;
  } catch {
    // gh missing or not signed in
  }

  let originUrl: string | null = null;
  if (row.working_dir && existsSync(row.working_dir)) {
    try {
      const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
        cwd: row.working_dir,
        timeout: 3_000,
      });
      originUrl = stdout.toString().trim() || null;
    } catch { /* no origin yet */ }
  }

  const ciWorkflowExists = Boolean(
    row.working_dir && existsSync(join(row.working_dir, '.github', 'workflows', 'ci.yml')),
  );

  return {
    pipelineId: row.id,
    ghInstalled,
    ghAuthenticated,
    hasOriginRemote: Boolean(originUrl),
    originUrl,
    ciWorkflowExists,
    defaultBranch: row.git_branch?.trim() || 'main',
  };
}

/**
 * Provision a GitHub remote repository for a local AgentFlow factory via `gh repo create`,
 * optionally scaffold & commit `.github/workflows/ci.yml`, and push the initial branch.
 */
export async function provisionGitHubRepository(
  pipelineId: string,
  options?: {
    repoName?: string;
    visibility?: 'private' | 'public';
    ensureCi?: boolean;
    pushInitial?: boolean;
  },
): Promise<ProvisionGitHubRepoResult> {
  const db = getDb();
  const pipeline = db
    .prepare('SELECT id, name, working_dir, blueprint_id, git_branch FROM pipelines WHERE id = ?')
    .get(pipelineId) as {
      id: string;
      name: string;
      working_dir: string;
      blueprint_id: string | null;
      git_branch: string | null;
    } | undefined;

  if (!pipeline) throw new AppError(404, 'Pipeline not found');
  if (!pipeline.working_dir || !existsSync(pipeline.working_dir)) {
    throw new AppError(400, 'Factory working directory does not exist');
  }

  const fallbackName = basename(pipeline.working_dir)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '') || `agentflow-${pipeline.id.slice(-6)}`;
  const repoName = (options?.repoName?.trim() || fallbackName);
  if (!SAFE_REPO_NAME_RE.test(repoName)) {
    throw new AppError(400, `Invalid GitHub repository name: "${repoName}"`);
  }

  const visibility: 'private' | 'public' = options?.visibility === 'public' ? 'public' : 'private';
  const pushInitial = options?.pushInitial !== false;
  const branch = pipeline.git_branch?.trim() || 'main';
  if (!isValidBranchName(branch)) {
    throw new AppError(400, `Invalid git branch name: "${branch}"`);
  }

  // Optionally scaffold & commit `.github/workflows/ci.yml` before pushing
  let ciCreated = false;
  if (options?.ensureCi !== false) {
    const ciRes = ensureCiWorkflow(pipeline.working_dir, pipeline.blueprint_id ?? undefined, false, branch);
    if (ciRes.created) {
      ciCreated = true;
      try {
        await execFileAsync('git', ['add', '--', '.github/workflows/ci.yml'], {
          cwd: pipeline.working_dir,
          timeout: 10_000,
        });
        await execFileAsync(
          'git',
          ['commit', '-m', 'ci: add AgentFlow GitHub Actions verification workflow', '--', '.github/workflows/ci.yml'],
          {
            cwd: pipeline.working_dir,
            timeout: 10_000,
          },
        );
      } catch { /* non-fatal if already committed or clean */ }
    }
  }

  // Check if origin already exists — if so, push cleanly instead of failing on `gh repo create`
  let existingOrigin: string | null = null;
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
      cwd: pipeline.working_dir,
      timeout: 3_000,
    });
    existingOrigin = stdout.toString().trim() || null;
  } catch { /* no origin yet */ }

  let repoUrl: string | null = existingOrigin;
  let pushed = false;

  if (existingOrigin) {
    if (pushInitial) {
      try {
        await execFileAsync('git', ['push', '-u', 'origin', '--', `refs/heads/${branch}`], {
          cwd: pipeline.working_dir,
          timeout: 30_000,
        });
        pushed = true;
      } catch (err) {
        throw new AppError(
          400,
          `Origin remote already exists (${existingOrigin}), push failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`,
        );
      }
    }
  } else {
    const ghArgs = [
      'repo',
      'create',
      repoName,
      visibility === 'public' ? '--public' : '--private',
      '--source=.',
      '--remote=origin',
      ...(pushInitial ? ['--push'] : []),
    ];
    try {
      const { stdout, stderr } = await execFileAsync('gh', ghArgs, {
        cwd: pipeline.working_dir,
        timeout: 45_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const combined = `${stdout}\n${stderr}`;
      const urlMatch = combined.match(/https:\/\/github\.com\/[^\s]+/);
      repoUrl = urlMatch?.[0] ?? null;
      pushed = pushInitial;
    } catch (err) {
      throw new AppError(
        400,
        `gh repo create failed (ensure 'gh auth login' is active): ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`,
      );
    }
  }

  const summary = existingOrigin
    ? `Origin remote already configured (${existingOrigin})${pushed ? ' — pushed latest commits' : ''}`
    : `Created ${visibility} GitHub repo ${repoUrl ?? repoName}${pushed ? ' and pushed initial branch' : ''}${ciCreated ? ' with CI workflow' : ''}`;

  db.prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)')
    .run(pipeline.id, logTimestamp(), 'success', `[GitHubDelivery] ${summary}`);

  upsertBlackboardEntry({
    pipelineId: pipeline.id,
    category: 'delivery',
    key: 'github_repository',
    value: JSON.stringify({ repoName, repoUrl, visibility, ciCreated, pushed }),
  });

  return {
    pipelineId: pipeline.id,
    repoName,
    repoUrl,
    visibility,
    ciCreated,
    pushed,
    summary,
  };
}
