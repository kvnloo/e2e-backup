import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EngineFrame } from '@e2e-dev/core/engine';
import type { Protocol } from 'devtools-protocol/types/protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Connection } from '../../src/cdp/connection.ts';
import { electronHandle } from '../../src/engine.ts';
import { FrameStream } from '../../src/frame-stream.ts';
import { PageTarget } from '../../src/page.ts';
import { Recorder } from '../../src/video.ts';
import { call, testSurface } from './helpers/surface.ts';

const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAMABQBAREA/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/AJiAD//Z';

/** A reply that a test can delay or reject. */
interface Held {
  answer(error?: string): void;
}

/** A page with a wire peer that enforces one active cast, and lets a test hold a reply. */
class Camera {
  readonly sent: string[] = [];
  readonly acked: number[] = [];
  readonly startOptions: Protocol.Page.StartScreencastRequest[] = [];
  active = false;
  private readonly holds = new Map<string, Held[]>();
  private receive: (message: string) => void = () => undefined;
  private readonly connection = new Connection({
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: Protocol.Page.StartScreencastRequest & { sessionId: number } };
      this.sent.push(method);
      if (method === 'Page.screencastFrameAck') this.acked.push(params.sessionId);
      if (method === 'Page.startScreencast') this.startOptions.push(params);
      let result = {};
      if (method === 'Page.getLayoutMetrics') result = { cssVisualViewport: { clientWidth: 10, clientHeight: 6 } };
      if (method === 'Page.captureScreenshot') result = { data: JPEG };
      const answer = (failure?: string): void => {
        const errorMessage = failure ?? (method === 'Page.startScreencast' && this.active ? 'screencast already active' : undefined);
        const error = errorMessage === undefined ? undefined : { message: errorMessage };
        if (method === 'Page.startScreencast' && error === undefined) this.active = true;
        if (method === 'Page.stopScreencast') this.active = false;
        queueMicrotask(() => this.receive(JSON.stringify({ id, result, error })));
      };
      const held = this.holds.get(method)?.shift();
      if (held === undefined) answer();
      else held.answer = answer;
    },
    onMessage: (handler) => {
      this.receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });
  readonly page: PageTarget;

  constructor(url = 'https://app.example') {
    this.page = new PageTarget(url, this.connection.session('page'), url);
  }

  get starts(): number {
    return this.startOptions.length;
  }

  /** Holds the next call of `method` until the returned `answer` is called. */
  hold(method: string): Held {
    const held: Held = { answer: () => undefined };
    this.holds.set(method, [...(this.holds.get(method) ?? []), held]);
    return { answer: (error) => held.answer(error) };
  }

  /** Emits a JPEG from a frame swap at the given epoch time in seconds. */
  frame(sessionId: number, timestamp: number, deviceWidth = 10): void {
    this.receive(JSON.stringify({
      sessionId: 'page',
      method: 'Page.screencastFrame',
      params: { data: JPEG, sessionId, metadata: { offsetTop: 0, pageScaleFactor: 1, deviceWidth, deviceHeight: 6, scrollOffsetX: 0, scrollOffsetY: 0, timestamp } },
    }));
  }
}

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** An encoder that writes its image stream as-is so a test can check it got frames. */
function encoderScript(): { directory: string; encoder: string } {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-video-'));
  directories.push(directory);
  const encoder = path.join(directory, 'ffmpeg.sh');
  writeFileSync(encoder, '#!/bin/sh\nfor output; do :; done\nexec cat > "$output"\n', { mode: 0o755 });
  return { directory, encoder };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('live frames', () => {
  it('seeds a still window and uses capped screencast JPEGs without requesting another capture or layout', async () => {
    const surface = testSurface();
    const camera = new Camera();
    surface['windowList'].add(camera.page);
    const handle = electronHandle(surface);
    const frames: EngineFrame[] = [];
    await handle.startFrames?.({ maxLongSide: 19, maxFps: 1, onFrame: (frame) => frames.push(frame) }, call());
    expect(camera.startOptions[0]).toMatchObject({ maxWidth: 19, maxHeight: 19 });
    await vi.waitFor(() => expect(frames).toHaveLength(1));

    const sent = camera.sent.length;
    camera.frame(1, 1_800_000_001.1234, 25);
    await vi.waitFor(() => expect(camera.acked).toContain(1));
    expect(frames[1]).toEqual({
      data: new Uint8Array(Buffer.from(JPEG, 'base64')),
      mediaType: 'image/jpeg',
      width: 20,
      height: 12,
      scale: 0.8,
      timestamp: 1_800_000_001_123,
    });
    expect(camera.sent.slice(sent)).toEqual(['Page.screencastFrameAck']);

    await handle.stopFrames?.(call());
    expect(camera.active).toBe(false);
    camera.frame(1, 1_800_000_002);
    expect(frames).toHaveLength(2);
  });

  it('follows window switches, dropping and acknowledging frames from outside the app', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    const allowed = new Camera();
    windows.add(allowed.page);
    const outside = new Camera(pathToFileURL(path.join(tmpdir(), 'outside.html')).href);
    const window = windows.add(outside.page)!;
    const handle = electronHandle(surface);
    const frames: EngineFrame[] = [];
    await handle.startFrames?.({ onFrame: (frame) => frames.push(frame) }, call());
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    windows.activate(window);
    await vi.waitFor(() => expect(allowed.active).toBe(false));
    outside.frame(2, 1_800_000_002);
    await vi.waitFor(() => expect(outside.acked).toContain(2));
    expect(outside.sent).not.toContain('Page.captureScreenshot');
    expect(frames).toHaveLength(1);

    windows.show(0);
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    await handle.dispose({ signal: call().signal });
    expect(allowed.active).toBe(false);
  });
});

describe('screencast lifecycle', () => {
  it('never restarts a stream stopped after its start failed when the window loads again', async () => {
    const camera = new Camera();
    const start = camera.hold('Page.startScreencast');
    const stream = new FrameStream({ onFrame: () => undefined }, () => true);
    const following = stream.follow(camera.page);
    start.answer('renderer busy');
    await expect(following).rejects.toThrow(/renderer busy/);
    await stream.stop();
    camera.page.emit('load');
    expect(camera.starts).toBe(1);
  });

  it('detaches its listener when stopping fails and starts a new cast on the same page', async () => {
    const camera = new Camera();
    const session = camera.page.session;
    const listen = session.on.bind(session);
    const detach = vi.fn();
    vi.spyOn(session, 'on').mockImplementation((event, handler) => {
      const off = listen(event, handler);
      return () => {
        off();
        if (event === 'Page.screencastFrame') detach();
      };
    });
    const surface = testSurface();
    surface['windowList'].add(camera.page);
    const handle = electronHandle(surface);
    const onFrame = vi.fn();
    await handle.startFrames?.({ onFrame }, call());

    const stop = camera.hold('Page.stopScreencast');
    const stopped = handle.stopFrames?.(call());
    stop.answer('renderer changed during stop');
    await expect(stopped).rejects.toThrow(/renderer changed during stop/);
    expect(detach).toHaveBeenCalledOnce();

    await handle.startFrames?.({ onFrame }, call());
    camera.frame(2, 1_800_000_002);
    await vi.waitFor(() => expect(camera.acked).toContain(2));
    expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ timestamp: 1_800_000_002_000 }));
    await handle.stopFrames?.(call());
  });

  it('waits for a pending stop and the replacement cast before capturing a hidden window', async () => {
    const camera = new Camera();
    const release = await camera.page.keepDrawing();
    const stop = camera.hold('Page.stopScreencast');
    const start = camera.hold('Page.startScreencast');
    release();

    const capture = camera.page.captured(() => camera.page.session.send('Page.captureScreenshot'));
    expect(camera.starts).toBe(1);
    expect(camera.sent).not.toContain('Page.captureScreenshot');
    stop.answer();
    await vi.waitFor(() => expect(camera.starts).toBe(2));
    expect(camera.sent).not.toContain('Page.captureScreenshot');

    start.answer();
    await expect(capture).resolves.toEqual({ data: JPEG });
    await vi.waitFor(() => expect(camera.active).toBe(false));
  });
});

describe.skipIf(process.platform === 'win32')('Recorder', () => {
  it('shares the cast with live frames and keeps each consumer running when the other stops', async () => {
    const { encoder } = encoderScript();
    const surface = testSurface({ env: { E2E_FFMPEG_PATH: encoder } });
    const camera = new Camera();
    surface['windowList'].add(camera.page);
    const handle = electronHandle(surface);
    const onFrame = vi.fn();
    const drawn = await camera.page.keepDrawing();
    await handle.startFrames?.({ maxLongSide: 19, onFrame }, call());
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalled());
    expect(camera.startOptions.at(-1)).toMatchObject({ maxWidth: 19, maxHeight: 19 });
    await handle.artifacts?.startVideo?.(call());
    await vi.waitFor(() => expect(camera.startOptions.at(-1)).toMatchObject({ maxWidth: 10, maxHeight: 6 }));
    expect(camera.starts).toBe(3);
    drawn();

    await handle.stopFrames?.(call());
    onFrame.mockClear();
    camera.frame(1, 1_800_000_001);
    await vi.waitFor(() => expect(camera.acked).toContain(1));
    expect(onFrame).not.toHaveBeenCalled();

    await handle.startFrames?.({ maxLongSide: 19, onFrame }, call());
    const [video] = (await handle.artifacts?.stopVideo?.(call())) ?? [];
    if (video === undefined || !('data' in video)) throw new Error('recording produced no video');
    const bytes = Buffer.from(JPEG, 'base64');
    expect(Buffer.from(await video.data.slice(0, bytes.length).arrayBuffer())).toEqual(bytes);
    expect(camera.starts).toBe(4);
    expect(camera.startOptions.at(-1)).toMatchObject({ maxWidth: 19, maxHeight: 19 });
    expect(camera.active).toBe(true);
    onFrame.mockClear();
    camera.frame(1, 1_800_000_002);
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ timestamp: 1_800_000_002_000 })));
    await handle.stopFrames?.(call());
    expect(camera.active).toBe(false);
  });

  it('starts no screencast for a window switch that the end of the recording left waiting', async () => {
    const { directory, encoder } = encoderScript();
    const one = new Camera();
    const two = new Camera();
    const startOne = one.hold('Page.startScreencast');
    const recorder = new Recorder(encoder, directory, 'video.webm', () => true);
    recorder.follow(one.page);
    recorder.follow(two.page);
    const stopping = recorder.stop();
    // The switch to the first window ends a second into the two the recording's end waits; the switch to the second then waits on the first's stop past them.
    const stopOne = one.hold('Page.stopScreencast');
    await wait(1000);
    startOne.answer();
    await stopping;
    stopOne.answer();
    await wait(100);
    expect(two.active).toBe(false);
    expect(two.starts).toBe(0);
  });
});
