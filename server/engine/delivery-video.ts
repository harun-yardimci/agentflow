import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getDb } from '../db/connection.js';
import { AppError } from '../middleware/error-handler.js';
import { logTimestamp } from '../lib/log-timestamp.js';
import { getGateArtifactsBaseDir, getPlaywrightStatus } from './browser-qa-runner.js';
import { createDeliveryPullRequest, resolveDeliveryBranch } from './merge-train.js';
import { listPipelineGates } from './verification-runner.js';
import { isAutoWorktreeQaSpec, runWorktreeE2eQa } from './worktree-e2e-runner.js';
import { createTempWorktreeFromRef } from './worktree-manager.js';

const execFileAsync = promisify(execFile);

const RECORDING_TIMEOUT_MS = 180_000;
const NETWORK_TIMEOUT_MS = 120_000;
// GitHub warns above 50 MB and rejects files above 100 MB.
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

const recording = new Set<string>();

export interface DeliveryRecording {
  dir: string;
  videoPath: string;
  posterPath: string | null;
  commit: string;
  checksPassed: boolean;
}

export interface DeliveryVideoResult {
  /** Link to the video on GitHub, or null when publishing it failed. */
  url: string | null;
  checksPassed: boolean;
  error?: string;
}

/** Record one browser run of the integration branch. A pipeline keeps at most one local recording. */
export async function recordDeliveryVideo(pipelineId: string): Promise<DeliveryRecording> {
  const { branch, gitRoot } = resolveDeliveryBranch(pipelineId);
  const playwright = await getPlaywrightStatus();
  if (!playwright.installed) {
    throw new AppError(400, `Recording a video needs Playwright. Run: ${playwright.installCommand}`);
  }

  const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', `refs/heads/${branch}`], { cwd: gitRoot });
  const commit = stdout.trim();
  const dir = join(getGateArtifactsBaseDir(), pipelineId.replace(/[^a-zA-Z0-9_-]/g, '_'), 'video');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const browserGate = listPipelineGates(pipelineId)
    .find((gate) => gate.enabled && gate.gateType === 'browser_qa' && isAutoWorktreeQaSpec(gate.command));
  const worktree = createTempWorktreeFromRef(gitRoot, commit, `video-${pipelineId}`);
  try {
    const outcome = await runWorktreeE2eQa({
      pipelineId,
      workingDir: worktree.path,
      commandSpec: browserGate?.command ?? 'auto',
      timeoutMs: RECORDING_TIMEOUT_MS,
      artifactDir: dir,
      recordVideo: true,
    });
    const file = readdirSync(dir).find((name) => name.endsWith('.webm'));
    if (!file || statSync(join(dir, file)).size === 0) {
      throw new AppError(400, `Could not record a video: ${(outcome.stderr || outcome.stdout).slice(0, 600)}`);
    }
    return {
      dir,
      videoPath: join(dir, file),
      posterPath: outcome.screenshotPath && existsSync(outcome.screenshotPath) ? outcome.screenshotPath : null,
      commit,
      checksPassed: outcome.status === 'passed',
    };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  } finally {
    worktree.cleanup();
  }
}

/**
 * Push the recording as a commit of its own under refs/agentflow/media. GitHub has no API for PR
 * attachments. A release or tag could trigger the project's publish workflows, and a branch would
 * be downloaded by every clone. This ref does neither.
 */
export async function pushRecording(gitRoot: string, prNumber: string, media: DeliveryRecording): Promise<string> {
  const temp = mkdtempSync(join(tmpdir(), 'af-media-'));
  try {
    const files = join(temp, 'files');
    const objects = join(temp, 'objects');
    mkdirSync(files);
    mkdirSync(objects);
    copyFileSync(media.videoPath, join(files, 'video.webm'));
    if (media.posterPath) copyFileSync(media.posterPath, join(files, 'screenshot.png'));

    const { stdout: objectPath } = await execFileAsync('git', ['rev-parse', '--git-path', 'objects'], { cwd: gitRoot });
    // New objects go to the temp directory, so the user's repository does not grow.
    const env = {
      ...process.env,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(gitRoot, objectPath.trim()),
      GIT_INDEX_FILE: join(temp, 'index'),
      GIT_TERMINAL_PROMPT: '0',
    };
    const git = async (...args: string[]) =>
      (await execFileAsync('git', args, { cwd: gitRoot, env, timeout: NETWORK_TIMEOUT_MS })).stdout.trim();

    for (const name of readdirSync(files)) {
      const blob = await git('hash-object', '-w', '--no-filters', join(files, name));
      await git('update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
    }
    const tree = await git('write-tree');
    const sha = await git('commit-tree', '--no-gpg-sign', tree, '-m', `Test video for PR #${prNumber}`);
    await git('push', '--no-verify', 'origin', `${sha}:refs/agentflow/media/pr-${prNumber}/${media.commit.slice(0, 12)}-${sha.slice(0, 8)}`);
    return sha;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function buildVideoComment(repoUrl: string, sha: string, media: DeliveryRecording): string {
  const videoUrl = `${repoUrl}/raw/${sha}/video.webm`;
  return [
    `**Test video** of \`${media.commit.slice(0, 8)}\``,
    media.checksPassed ? 'Browser checks passed.' : 'Browser checks **failed** during this recording.',
    media.posterPath && `[![Screenshot from the test](${repoUrl}/raw/${sha}/screenshot.png)](${videoUrl})`,
    `[Download the video](${videoUrl})`,
  ].filter(Boolean).join('\n\n');
}

/** Record first, so a recording that cannot start leaves GitHub untouched. */
export async function deliverPullRequestWithVideo(
  pipelineId: string,
  options?: { title?: string; body?: string; draft?: boolean },
): Promise<ReturnType<typeof createDeliveryPullRequest> & { video: DeliveryVideoResult }> {
  if (recording.has(pipelineId)) throw new AppError(409, 'A video is already being recorded for this pipeline');
  recording.add(pipelineId);
  try {
    const media = await recordDeliveryVideo(pipelineId);
    if (statSync(media.videoPath).size > MAX_VIDEO_BYTES) {
      rmSync(media.dir, { recursive: true, force: true });
      throw new AppError(400, 'The recorded video is larger than 50 MB, so the PR was not opened');
    }

    let pr: ReturnType<typeof createDeliveryPullRequest>;
    try {
      pr = createDeliveryPullRequest(pipelineId, options);
    } catch (err) {
      rmSync(media.dir, { recursive: true, force: true });
      throw err;
    }

    const insertLog = getDb().prepare('INSERT INTO logs (pipeline_id, time, type, msg) VALUES (?, ?, ?, ?)');
    try {
      const match = /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/(\d+)/.exec(pr.prUrl);
      if (!match) throw new Error(`Unexpected PR address: ${pr.prUrl}`);
      const { gitRoot } = resolveDeliveryBranch(pipelineId);
      const sha = await pushRecording(gitRoot, match[2]!, media);
      await execFileAsync('gh', ['pr', 'comment', pr.prUrl, '--body', buildVideoComment(match[1]!, sha, media)], {
        cwd: gitRoot, timeout: NETWORK_TIMEOUT_MS,
      });
      rmSync(media.dir, { recursive: true, force: true });
      insertLog.run(pipelineId, logTimestamp(), 'success', `Test video added to ${pr.prUrl}`);
      return { ...pr, video: { url: `${match[1]}/raw/${sha}/video.webm`, checksPassed: media.checksPassed } };
    } catch (err) {
      const error = `PR is open, but the video could not be added: ${(err as Error).message.slice(0, 300)}. It is saved at ${media.videoPath}`;
      insertLog.run(pipelineId, logTimestamp(), 'warning', error);
      return { ...pr, video: { url: null, checksPassed: media.checksPassed, error } };
    }
  } finally {
    recording.delete(pipelineId);
  }
}
