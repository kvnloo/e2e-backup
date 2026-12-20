/**
 * A page's one screencast shared by the video and live frames, on scripted
 * pages: Playwright gets settings it accepts, a recording that fails to start
 * or a stream that fails to restart leaves the other holder whole (and
 * errors the stream), and Chromium never hands a video frames of the
 * stream's size.
 */

import type { Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import type { EngineFrame } from '@e2e-dev/core/engine';
import type { Session } from '../../src/chromium/cdp/connection.ts';
import { chromiumLiveFrames, sessionScreencast } from '../../src/chromium/screencast.ts';
import { screencastOf, withLiveFrames } from '../../src/screencast.ts';
import type { AttemptVideo } from '../../src/video.ts';

/** A JPEG header up to its Start of Frame: 32x16 pixels. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, 0x01, 0x22, 0x00]);

/** A Playwright page whose screencast logs each start's settings and can fail a recording's start or a stream's. */
function playwrightPage(viewport = { width: 1000, height: 500 }) {
  const starts: { path?: string; size?: { width: number; height: number }; fps?: number }[] = [];
  const fail = { record: false, stream: false };
  let running = false;
  const page = {
    viewportSize: () => viewport,
    screencast: {
      start: async (options: { path?: string; size?: { width: number; height: number }; fps?: number }) => {
        if (running) throw new Error('screencast already running');
        if (options.fps !== undefined && !Number.isInteger(options.fps)) throw new Error(`expected integer, got float ${options.fps}`);
        if (options.path === undefined ? fail.stream : fail.record) throw new Error('start failed');
        const { path, size, fps } = options;
        starts.push({ ...(path === undefined ? {} : { path }), ...(size === undefined ? {} : { size }), ...(fps === undefined ? {} : { fps }) });
        running = true;
      },
      stop: async () => {
        running = false;
      },
    },
  } as unknown as Page;
  return { page, starts, fail, isRunning: () => running };
}

/** A video that records nothing itself, so the screencast holds only what the test asks. */
const noVideo: AttemptVideo = {
  arm: async () => undefined,
  pageOpened: async () => undefined,
  pageClosing: async () => undefined,
  pageClosed: async () => undefined,
  stop: async () => [],
  abandon: async () => undefined,
};

const recording = { path: '/tmp/video.webm', size: { width: 640, height: 480 }, frame: () => undefined };

describe('Playwright page screencast', () => {
  it('starts a stream at a whole frame rate and an even size, whatever the reader asked', async () => {
    const { page, starts } = playwrightPage();
    const framed = withLiveFrames(noVideo);
    await framed.pageOpened(page);
    await framed.startFrames({ maxFps: 7.5, maxLongSide: 333, onFrame: () => undefined });
    expect(starts).toEqual([{ size: { width: 332, height: 166 }, fps: 8 }]);
  });

  it('keeps a running stream when a recording fails to start', async () => {
    const { page, starts, fail, isRunning } = playwrightPage();
    const framed = withLiveFrames(noVideo);
    await framed.pageOpened(page);
    await framed.startFrames({ onFrame: () => undefined });
    fail.record = true;
    await expect(screencastOf(page).record(recording)).rejects.toThrow('start failed');
    expect(isRunning()).toBe(true);
    expect(starts.map((start) => start.path)).toEqual([undefined, undefined]);
  });

  it('ends a recording when the stream cannot restart after it, and errors the stream', async () => {
    const { page, starts, fail, isRunning } = playwrightPage();
    const framed = withLiveFrames(noVideo);
    await framed.pageOpened(page);
    const errors: unknown[] = [];
    await framed.startFrames({ onFrame: () => undefined, onError: (cause) => errors.push(cause) });
    await screencastOf(page).record(recording);
    fail.stream = true;
    await expect(screencastOf(page).unrecord()).resolves.toBeUndefined();
    expect(errors).toEqual([new Error('start failed')]);
    expect(isRunning()).toBe(false);
    expect(starts.map((start) => start.path)).toEqual([undefined, '/tmp/video.webm']);
  });
});

/** A CDP session that answers every command and lets the test fire screencast frames. */
function chromiumSession() {
  const listeners = new Set<(event: unknown) => void>();
  const session = {
    send: async () => ({}),
    on: (_event: string, handler: (event: unknown) => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  } as unknown as Session;
  const paint = (): void => {
    const event = { data: JPEG.toString('base64'), metadata: { deviceWidth: 32, timestamp: Date.now() / 1000 }, sessionId: 1 };
    for (const listener of listeners) listener(event);
  };
  return { session, paint };
}

describe('Chromium page screencast', () => {
  it('hands a video only frames of the screencast started at its settings', async () => {
    const { session, paint } = chromiumSession();
    const frames = chromiumLiveFrames();
    const streamed: EngineFrame[] = [];
    await frames.follow(session, async () => undefined);
    await frames.start({ onFrame: (frame) => streamed.push(frame) });
    const encoded: Buffer[] = [];
    const recorded = sessionScreencast(session).record({
      params: { format: 'jpeg', quality: 90, maxWidth: 640, maxHeight: 480 },
      frame: async (jpeg) => {
        encoded.push(jpeg);
      },
    });
    // A paint of the stream's screencast that lands before the video's restart.
    paint();
    await recorded;
    expect(encoded).toHaveLength(0);
    paint();
    expect(encoded).toHaveLength(1);
    expect(streamed).toHaveLength(2);
  });

  it('pushes a seeded still to an already-attached stream on a quiet tab', async () => {
    const { session } = chromiumSession();
    const frames = chromiumLiveFrames();
    const streamed: EngineFrame[] = [];
    await frames.follow(session, async () => undefined);
    await frames.start({ onFrame: (frame) => streamed.push(frame) });
    sessionScreencast(session).seed(JPEG, 32);
    expect(streamed).toHaveLength(1);
    // A second seed once a frame is already cached does not duplicate delivery.
    sessionScreencast(session).seed(JPEG, 32);
    expect(streamed).toHaveLength(1);
  });
});
