import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { getDb } from '../db/connection.js';

const docker = promisify(execFile);
const runLabel = 'io.agentflow.run';
const fullId = /^[a-f0-9]{64}$/;

async function engineId(env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await docker('docker', ['info', '--format', '{{.ID}}'], { env, timeout: 5_000 });
  const id = stdout.trim();
  if (!id) throw new Error('Missing Docker engine identity');
  return id;
}

/** A created container cannot write to the workspace until its ID has been committed to SQLite. */
export async function createTrackedAgent(
  runId: string, runArgs: string[], env: NodeJS.ProcessEnv, timeoutMs: number,
): Promise<string> {
  const engine = await engineId(env);
  const args = ['create', '--label', `${runLabel}=${runId}`, ...runArgs.slice(1)];
  const { stdout } = await docker('docker', args, { env, timeout: timeoutMs || 120_000 })
    .catch(() => { // execFile errors include the entire prompt and command line.
      throw new Error('Could not create Docker agent container. Check the sandbox image and mounts.');
    });
  const id = stdout.trim();
  if (!fullId.test(id)) throw new Error('Invalid Docker agent container ID');
  try {
    const update = getDb().prepare(`
      UPDATE execution_runs
      SET metadata_json = json_set(metadata_json, '$.agentContainer', json_object('id', ?, 'engineId', ?))
      WHERE id = ? AND status = 'running' AND json_type(metadata_json, '$.agentContainer') IS NULL
        AND EXISTS (SELECT 1 FROM tasks WHERE id = execution_runs.task_id AND current_run_id = execution_runs.id)
    `).run(id, engine, runId);
    if (!update.changes) throw new Error('Docker agent run is no longer current');
    return id;
  } catch (error) {
    await docker('docker', ['rm', '-f', id], { env, timeout: 5_000 }).catch(() => {});
    throw error;
  }
}

/** Only remove the exact container created for this run. A failed lookup is not proof of absence. */
export async function removeInterruptedAgent(
  runId: string, container: { id: string; engineId: string }, stillOrphaned: () => boolean,
): Promise<void> {
  if (!fullId.test(container.id) || await engineId(process.env) !== container.engineId) {
    throw new Error('Cannot confirm the original Docker engine and container');
  }
  const lookup = async () => {
    const { stdout } = await docker('docker', [
      'container', 'ls', '--all', '--no-trunc', '--filter', `id=${container.id}`,
      '--format', `{{.ID}} {{.Label "${runLabel}"}}`,
    ], { timeout: 5_000 });
    return stdout.trim();
  };
  const match = await lookup();
  if (!match) return;
  if (match !== `${container.id} ${runId}` || !stillOrphaned()) {
    throw new Error('Docker container ownership changed');
  }
  // --rm can win the race with forced removal. Confirm the result in either case.
  await docker('docker', ['rm', '-f', container.id], { timeout: 5_000 }).catch(() => {});
  for (const waitMs of [0, 100, 250, 500, 1000]) {
    if (waitMs) await delay(waitMs);
    const remaining = await lookup();
    if (!remaining) return;
    if (remaining !== match) break;
  }
  throw new Error('Previous Docker agent still present');
}
