import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlaywrightStatus, runBrowserQaGate, VIDEO_FILE_NAME } from '../server/engine/browser-qa-runner.js';

const { installed } = await getPlaywrightStatus();

describe.skipIf(!installed)('browser QA in a real browser', () => {
  let server: Server;
  let dir: string;
  let body: string;

  const run = (recordVideo = false) => runBrowserQaGate({
    urlSpec: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    pipelineId: 'p1', timeoutMs: 10_000, artifactDir: dir, recordVideo,
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'af-browser-qa-'));
    server = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(`<html><head><link rel="icon" href="data:,"></head><body>${body}</body></html>`);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });
  afterEach(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('passes a working page and records a video only on request', async () => {
    body = '<h1>Ready</h1>';
    expect((await run()).status).toBe('passed');
    const videos = () => readdirSync(dir).filter((name) => name.endsWith('.webm'));
    expect(videos()).toEqual([]);
    expect((await run(true)).status).toBe('passed');
    expect(videos()).toHaveLength(1);
    expect(statSync(join(dir, videos()[0]!)).size).toBeGreaterThan(0);
  }, 30_000);

  it('keeps the video of the main page apart from popups', async () => {
    body = '<h1>Main</h1><script>window.open("/popup")</script>';
    await run(true);
    expect(readdirSync(dir).filter((name) => name.endsWith('.webm')).length).toBeGreaterThan(1);
    expect(statSync(join(dir, VIDEO_FILE_NAME)).size).toBeGreaterThan(0);
  }, 30_000);

  it.each([
    ['build error overlay', '<h1>App</h1><vite-error-overlay></vite-error-overlay>'],
    ['crash', 'Application error: a client-side exception has occurred'],
  ])('fails a page that shows a %s', async (_name, html) => {
    body = html;
    expect((await run()).status).toBe('failed');
  }, 30_000);
});
