/**
 * `screen.stream.frames()` through the runner on real Chromium: a reader gets
 * real JPEG frames of a page that keeps repainting, a stream read beside a
 * recording shares its screencast without costing the video, and the screen
 * still acts once its stream stops.
 */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { resultByTitle, runProject, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';

const SUITE = `import { expect, test } from 'e2e';

/** Reads frames until three of them differ, checking each as it comes. */
async function readFrames(stream) {
  const seen = new Set();
  let previous = 0;
  for await (const frame of stream) {
    expect([frame.data[0], frame.data[1], frame.mediaType, frame.redaction]).toEqual([0xff, 0xd8, 'image/jpeg', 'incomplete']);
    expect(frame.width > 0 && frame.height > 0 && frame.scale > 0).toBe(true);
    expect(frame.timestamp).toBeGreaterThanOrEqual(previous);
    previous = frame.timestamp;
    seen.add(Buffer.from(frame.data).toString('base64'));
    if (seen.size >= 3) break;
  }
  expect(seen.size).toBe(3);
}

test('streams live frames', async ({ screen }) => {
  await screen.navigate('/animated');
  await readFrames(screen.stream.frames({ maxFps: 15, signal: AbortSignal.timeout(15_000) }));
  await screen.getByRole('button', { name: 'Pause' }).click();
  await expect(screen.getByRole('status', { name: 'State' })).toHaveText('paused');
});

test('streams beside a recording', async ({ screen }) => {
  await screen.navigate('/animated');
  await screen.startRecording({ name: 'live' });
  await readFrames(screen.stream.frames({ maxFps: 15, signal: AbortSignal.timeout(15_000) }));
  await screen.getByRole('button', { name: 'Pause' }).click();
  await expect(screen.getByRole('status', { name: 'State' })).toHaveText('paused');
  const videos = await screen.stopRecording();
  expect(videos).toHaveLength(1);
});
`;

describe('screen.stream on Chromium', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    ({ outcome, project } = await runProject({ 'tests/suite.e2e.ts': SUITE }, { appUrl: app.url, config: { cache: 'off', video: 'off' } }));
  }, 180_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('reads distinct JPEG frames of a repainting page, then acts on it', () => {
    const result = resultByTitle(outcome, 'streams live frames');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
  });

  it('keeps the recording whole while a stream reads the same screencast', () => {
    const result = resultByTitle(outcome, 'streams beside a recording');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
    const attempt = result.attempts[0]!;
    expect(attempt.cleanup).toBe('complete');
    const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
    expect(videos.map((video) => video.path)).toEqual([expect.stringMatching(/recordings\/001-live\.webm$/)]);
    const file = path.join(project.dir, '.e2e', 'results', videos[0]!.path!);
    expect(existsSync(file) && statSync(file).size).toBeGreaterThan(0);
  });
});
