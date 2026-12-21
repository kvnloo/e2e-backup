import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigurationError, defineEngine, EngineError, type EngineEvent } from '@e2e-dev/core/lib/engine/index';
import type { EngineCall, SessionVideoSegment, TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { sessionRecordings } from '@e2e-dev/core/lib/run/recordings';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/client';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';

const operation: EngineCall = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' };

describe('screen recordings', () => {
  let dir: string;
  let calls: string[];
  let written: string[];
  let failStart: boolean;
  let registered: { kind: string; path: string; startedAt: string | undefined }[];
  let linked: string[];

  const session = (video = true, stopFailure?: Error) =>
    ({
      artifacts: {
        screenshot: async () => 'screenshots/001.png',
        ...(video
          ? {
              startVideo: async () => {
                calls.push('start');
                if (failStart) throw new Error('device refused to record');
              },
              stopVideo: async (): Promise<readonly SessionVideoSegment[]> => {
                calls.push('stop');
                if (stopFailure) throw stopFailure;
                return written.map((relative) => {
                  if (relative.startsWith('https://')) return { url: relative, mediaType: 'video/mp4', startedAt: '2026-10-27T10:00:00.000Z' };
                  mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
                  writeFileSync(path.join(dir, relative), String(calls.length));
                  return { path: relative, startedAt: '2026-10-27T10:00:00.000Z' };
                });
              },
            }
          : {}),
      },
    }) as unknown as TargetSession;

  const sink = (): ArtifactSink => ({
    dir,
    register: (kind, relative, options) => {
      registered.push({ kind, path: relative, startedAt: options?.startedAt });
      return `artifact-${String(registered.length)}`;
    },
    link: (url) => {
      linked.push(url);
      return `link-${String(linked.length)}`;
    },
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-app-recording-'));
    calls = [];
    written = ['video/video.webm'];
    failStart = false;
    registered = [];
    linked = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('moves each span into recordings/, numbered per session, and returns absolute paths', async () => {
    const recordings = sessionRecordings(session(), 'web');
    await recordings.startSpan('dialog opens', operation);
    expect(recordings.spanRunning).toBe(true);
    const first = await recordings.stopSpan(operation, sink());
    expect(first.videos).toEqual([{ path: path.join(dir, 'recordings', '001-dialog_opens.webm'), startedAt: '2026-10-27T10:00:00.000Z' }]);
    expect(existsSync(path.join(dir, 'video', 'video.webm'))).toBe(false);

    written = ['video/video-part2.webm', 'video/video-part3.webm'];
    await recordings.startSpan(undefined, operation);
    const second = await recordings.stopSpan(operation, sink());
    expect(second.videos.map((video) => ('path' in video ? path.relative(dir, video.path) : video.url))).toEqual([
      path.join('recordings', '002-recording.webm'),
      path.join('recordings', '002-recording-part2.webm'),
    ]);
    expect(second.ids).toEqual(['artifact-2', 'artifact-3']);
    expect(registered.map((artifact) => artifact.kind)).toEqual(['video', 'video', 'video']);
    expect(readFileSync(path.join(dir, 'recordings', '001-dialog_opens.webm'), 'utf8')).toBe('2');
    expect(calls).toEqual(['start', 'stop', 'start', 'stop']);
    expect(recordings.spanRunning).toBe(false);
  });

  it('returns a provider link as a url and registers it as a link', async () => {
    written = ['https://videos.example.com/lease/1.mp4'];
    const recordings = sessionRecordings(session(), 'web');
    await recordings.startSpan('hosted', operation);
    const { videos, ids } = await recordings.stopSpan(operation, sink());
    expect(videos).toEqual([{ url: 'https://videos.example.com/lease/1.mp4', mediaType: 'video/mp4', startedAt: '2026-10-27T10:00:00.000Z' }]);
    expect(ids).toEqual(['link-1']);
    expect(registered).toEqual([]);
  });

  it('refuses a span with a file outside the attempt directory before moving any of its files', async () => {
    written = ['video/video.webm', `../${path.basename(dir)}/video/video-part2.webm`];
    const recordings = sessionRecordings(session(), 'web');
    await recordings.startSpan('escape', operation);
    await expect(recordings.stopSpan(operation, sink())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(existsSync(path.join(dir, 'video', 'video.webm'))).toBe(true);
    expect(existsSync(path.join(dir, 'recordings'))).toBe(false);
    expect(registered).toEqual([]);
  });

  it("refuses a span while the attempt's video holds the recorder, and leaves the attempt's video alone", async () => {
    const recordings = sessionRecordings(session(), 'web');
    await recordings.startAttemptVideo(operation);
    await expect(recordings.startSpan('x', operation)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining("video: 'off'"),
    });
    await expect(recordings.stopSpan(operation, sink())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toEqual(['start']);
    expect(await recordings.stopAttemptVideo(operation)).toEqual([{ path: 'video/video.webm', startedAt: '2026-10-27T10:00:00.000Z' }]);
    await recordings.startSpan('after', operation);
    expect(calls).toEqual(['start', 'stop', 'start']);
  });

  it('ignores a withheld video only when the attempt would discard it', async () => {
    const denied = Object.assign(new ConfigurationError('POLICY_DENIED', 'Recording withheld'), { videoDiscarded: true });
    const recordings = sessionRecordings(session(true, denied), 'web');
    await recordings.startAttemptVideo(operation);
    await expect(recordings.stopAttemptVideo(operation, { discard: true })).resolves.toEqual([]);
    await recordings.startAttemptVideo(operation);
    await expect(recordings.stopAttemptVideo(operation, { discard: false })).rejects.toBe(denied);

    const invalid = Object.assign(new ConfigurationError('INVALID_CONFIG', 'Invalid recording settings'), { videoDiscarded: true });
    const misconfigured = sessionRecordings(session(true, invalid), 'web');
    await misconfigured.startAttemptVideo(operation);
    await expect(misconfigured.stopAttemptVideo(operation, { discard: true })).rejects.toBe(invalid);

    const other = new ConfigurationError('POLICY_DENIED', 'Provider blocked the stop');
    const refused = sessionRecordings(session(true, other), 'web');
    await refused.startAttemptVideo(operation);
    await expect(refused.stopAttemptVideo(operation, { discard: true })).rejects.toBe(other);

    const timeout = Object.assign(new EngineError('OPERATION_TIMEOUT', 'Mask check timed out', { retryable: false }), { videoDiscarded: true });
    const stalled = sessionRecordings(session(true, timeout), 'web');
    await stalled.startAttemptVideo(operation);
    await expect(stalled.stopAttemptVideo(operation, { discard: true })).rejects.toBe(timeout);

    const broken = sessionRecordings(session(true, new Error('disk full')), 'web');
    await broken.startAttemptVideo(operation);
    await expect(broken.stopAttemptVideo(operation, { discard: true })).rejects.toThrow('disk full');
  });

  async function interruptedRecording(videoDiscarded: boolean | undefined) {
    let first = true;
    const engine = defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: startWith({ artifacts: {
        screenshot: async () => new Blob(),
        startVideo: async () => undefined,
        stopVideo: async () => {
          if (first) {
            first = false;
            const error = new Error('stop interrupted');
            throw videoDiscarded === undefined ? error : Object.assign(error, { videoDiscarded });
          }
          return [{ data: new Blob(['saved'], { type: 'video/webm' }), startedAt: '2026-10-27T10:00:00.000Z' }];
        },
      } }),
    });
    const { fixtures: { screen } } = await attemptFixtures(engine, { artifacts: sink() });
    await screen.startRecording({ name: 'original' });
    return screen;
  }

  it('recovers the original recording once when the engine reports a pending stop', async () => {
    const screen = await interruptedRecording(false);
    await expect(screen.stopRecording()).rejects.toThrow('stop interrupted');
    await expect(screen.startRecording()).rejects.toThrow('already running');
    const [video] = await screen.stopRecording();
    expect(video).toMatchObject({ path: path.join(dir, 'recordings', '001-original.webm') });
    await expect(screen.stopRecording()).rejects.toThrow('no recording is running');
    expect(registered).toHaveLength(1);
  });

  it.each([true, undefined])('releases the recording after a stop error with videoDiscarded set to %s', async (videoDiscarded) => {
    const screen = await interruptedRecording(videoDiscarded);
    await expect(screen.stopRecording()).rejects.toThrow('stop interrupted');
    await expect(screen.stopRecording()).rejects.toThrow('no recording is running');
    await screen.startRecording({ name: 'next' });
    const [video] = await screen.stopRecording();
    expect(video).toMatchObject({ path: path.join(dir, 'recordings', '002-next.webm') });
    expect(registered).toHaveLength(1);
  });

  it('refuses a second span, also while the first one stops, and a stop with nothing running', async () => {
    const recordings = sessionRecordings(session(), 'web');
    await expect(recordings.stopSpan(operation, sink())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('screen.startRecording()') });
    await recordings.startSpan('one', operation);
    await expect(recordings.startSpan('two', operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('already running') });
    const stopping = recordings.stopSpan(operation, sink());
    await expect(recordings.startSpan('three', operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('already running') });
    await stopping;
    expect(calls).toEqual(['start', 'stop']);
  });

  it('refuses on an engine without video', async () => {
    await expect(sessionRecordings(session(false), 'phone').startSpan('x', operation)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('target "phone"'),
    });
  });

  it('stops a start that failed, so the next start begins from nothing', async () => {
    const recordings = sessionRecordings(session(), 'web');
    failStart = true;
    await expect(recordings.startSpan('x', operation)).rejects.toThrow('device refused to record');
    expect(recordings.spanRunning).toBe(false);
    expect(calls).toEqual(['start', 'stop']);
    failStart = false;
    await recordings.startSpan('y', operation);
    const { videos } = await recordings.stopSpan(operation, sink());
    expect('path' in videos[0] && path.basename(videos[0].path)).toBe('001-y.webm');
  });

  it('fails a stop whose engine wrote no video', async () => {
    written = [];
    const recordings = sessionRecordings(session(), 'web');
    await recordings.startSpan(undefined, operation);
    await expect(recordings.stopSpan(operation, sink())).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'nothing was shown while recording' });
    expect(recordings.spanRunning).toBe(false);
  });
});

describe('screen.stopRecording with a failure the engine reported', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-app-recording-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves and registers the recording, then fails the step with the failure', async () => {
    let report: ((event: EngineEvent) => void) | undefined;
    const broke = new Error('unhandled alert dialog: saved');
    const engine = defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: async () => ({
        launch: async (options) => {
          report = options.onEvent;
          return {
            artifacts: {
              screenshot: async () => new Blob(['png'], { type: 'image/png' }),
              startVideo: async () => undefined,
              stopVideo: async () => {
                report?.({ type: 'error', error: broke });
                return [{ data: new Blob(['webm'], { type: 'video/webm' }), startedAt: '2026-12-12T10:00:00.000Z' }];
              },
            },
            dispose: async () => undefined,
          };
        },
        dispose: async () => undefined,
      }),
    });
    const registered: { kind: string; path: string }[] = [];
    const artifacts: ArtifactSink = {
      dir,
      register: (kind, relative) => {
        registered.push({ kind, path: relative });
        return `artifact-${String(registered.length)}`;
      },
      link: () => 'link',
    };
    const { fixtures, steps } = await attemptFixtures(engine, { artifacts });
    await fixtures.screen.startRecording({ name: 'span' });
    await expect(fixtures.screen.stopRecording()).rejects.toBe(broke);
    expect(registered).toEqual([{ kind: 'video', path: path.join('recordings', '001-span.webm') }]);
    expect(readFileSync(path.join(dir, 'recordings', '001-span.webm'), 'utf8')).toBe('webm');
    expect(steps.completed().at(-1)).toMatchObject({ api: 'screen.stopRecording', status: 'failed', artifacts: ['artifact-1'] });
  });
});
