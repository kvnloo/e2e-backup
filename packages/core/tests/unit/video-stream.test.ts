import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Engine, EngineFrame, EngineRuntime, EngineSessionHandle, EngineVideoChunk, EngineVideoConfig } from '../../src/engine/index.ts';
import { createFrameCapture } from '../../src/engine/frame-route.ts';
import { createHandleSession } from '../../src/engine/session.ts';
import { screenStream } from '../../src/run/frame-stream.ts';
import { frameEncoder } from '../../src/run/h264-encoder.ts';
import type { TargetSession } from '../../src/engine/surface.ts';
import type { ScreenStream, ScreenVideoChunk } from '../../src/types.ts';

const CLOSE = { origin: 'test', signal: new AbortController().signal, timeoutMs: 2_000 } as const;

const CONFIG: EngineVideoConfig = { codec: 'avc1.42C01F', description: Uint8Array.of(1, 0x42, 0xc0, 0x1f, 0xff, 0xe1, 0, 1, 0x67, 1, 0, 1, 0x68), width: 4, height: 2 };

function key(n: number, config?: EngineVideoConfig): EngineVideoChunk {
  return config === undefined ? { type: 'key', data: Uint8Array.of(n), timestamp: n } : { type: 'key', data: Uint8Array.of(n), timestamp: n, config };
}

function delta(n: number): EngineVideoChunk {
  return { type: 'delta', data: Uint8Array.of(n), timestamp: n };
}

function videoHandle(stop: () => Promise<void> = async () => undefined) {
  const events: string[] = [];
  const state: { push: ((chunk: EngineVideoChunk) => void) | undefined; clear: (() => void) | undefined; starts: number; stops: number; options: unknown[] } = {
    push: undefined,
    clear: undefined,
    starts: 0,
    stops: 0,
    options: [],
  };
  const handle: EngineSessionHandle = {
    startVideoStream: async ({ onChunk, onClear, onError: _onError, ...rest }) => {
      events.push('start');
      state.options.push(rest);
      state.starts += 1;
      state.push = onChunk;
      state.clear = onClear;
    },
    stopVideoStream: async () => {
      events.push('stop');
      await stop();
      state.stops += 1;
      state.push = undefined;
      events.push('stopped');
    },
    dispose: async () => void events.push('dispose'),
  };
  return { handle, events, state };
}

async function openStream(handle: EngineSessionHandle): Promise<{ session: TargetSession; stream: ScreenStream; close: () => Promise<void>; endAttempt: () => void }> {
  const engine = { name: 'toy', version: '1.0.0', platform: 'toy' } as Engine;
  const { session, open } = createHandleSession({ engine, targetName: 'toy', artifactsDir: tmpdir() });
  const runtime = { launch: async () => handle, dispose: async () => undefined } as unknown as EngineRuntime;
  await open(runtime, { signal: new AbortController().signal });
  onTestFinished(() => session.close(CLOSE));
  const attempt = new AbortController();
  return { session, stream: screenStream(session, 'toy', attempt.signal), close: () => session.close(CLOSE), endAttempt: () => attempt.abort() };
}

async function running(state: { readonly push: ((chunk: EngineVideoChunk) => void) | undefined }): Promise<(chunk: EngineVideoChunk) => void> {
  await vi.waitFor(() => expect(state.push).toBeDefined());
  return state.push!;
}

function shape(chunk: ScreenVideoChunk | undefined): string {
  return chunk === undefined ? 'done' : `${chunk.type}${String(chunk.timestamp)}${chunk.config === undefined ? '' : '+config'}`;
}

async function reads(reader: ReadableStreamDefaultReader<ScreenVideoChunk>, count: number): Promise<string[]> {
  const seen: string[] = [];
  for (let n = 0; n < count; n++) seen.push(shape((await reader.read()).value));
  return seen;
}

describe('screen.stream.video', () => {
  it('refuses at once an engine that streams neither video nor frames, and options it cannot honor', async () => {
    const { stream: plain } = await openStream({ dispose: async () => undefined });
    expect(() => plain.video({ codec: 'h264' })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));

    const { stream } = await openStream(videoHandle().handle);
    for (const options of [{ codec: 'vp9' }, { codec: 'h264', maxFps: 0 }, { codec: 'h264', bitrate: 1.5 }, { codec: 'h264', keyframeIntervalMs: -1 }, { codec: 'h264', quality: 1 }, undefined]) {
      expect(() => stream.video(options as never)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('starts on the first read and starts every reader on a configured keyframe, replaying the current GOP to a late one', async () => {
    const { handle, state } = videoHandle();
    const { stream } = await openStream(handle);
    const unread = stream.video({ codec: 'h264', bitrate: 2_000_000 });
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves a stream nobody reads starts no encoder
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.starts).toBe(0);

    const first = stream.video({ codec: 'h264', maxFps: 10, keyframeIntervalMs: 1_000 }).getReader();
    const firstRead = first.read();
    const push = await running(state);
    expect(state.options).toEqual([{ codec: 'h264', maxFps: 10, maxLongSide: undefined, bitrate: undefined, keyframeIntervalMs: 1_000 }]);
    push(delta(0));
    push(key(1, CONFIG));
    push(delta(2));
    const opened = (await firstRead).value;
    expect(opened).toMatchObject({ type: 'key', timestamp: 1, redaction: 'incomplete', config: { codec: 'avc1.42C01F', width: 4, height: 2, scale: 1 } });
    expect(await reads(first, 1)).toEqual(['delta2']);

    const late = stream.video({ codec: 'h264', maxFps: 5 }).getReader();
    expect(await reads(late, 2)).toEqual(['key1+config', 'delta2']);
    push(key(3));
    expect(await reads(first, 1)).toEqual(['key3']);
    expect(await reads(late, 1)).toEqual(['key3']);
    expect(state.starts).toBe(1);

    for (let n = 4; n < 70; n++) push(delta(n));
    const third = stream.video({ codec: 'h264', maxFps: 5 }).getReader();
    const thirdRead = third.read();
    await vi.waitFor(() => expect(state.starts).toBe(2));
    state.push!(key(70, CONFIG));
    expect(shape((await thirdRead).value)).toBe('key70+config');
    await unread.cancel();
  });

  it('combines shared video bounds using defaults without downgrading default readers', async () => {
    const { handle, state } = videoHandle();
    const { stream } = await openStream(handle);
    const open = async (options: { readonly maxFps?: number; readonly bitrate?: number; readonly keyframeIntervalMs?: number }, starts: number): Promise<void> => {
      void stream.video({ codec: 'h264', ...options }).getReader().read();
      await vi.waitFor(() => expect(state.starts).toBe(starts));
    };
    await open({ bitrate: 500_000, keyframeIntervalMs: 5_000 }, 1);
    await open({}, 2);
    await open({ bitrate: 400_000, keyframeIntervalMs: 8_000 }, 2);
    await open({ maxFps: 30, bitrate: 3_000_000, keyframeIntervalMs: 500 }, 3);
    await open({}, 3);
    await open({ maxFps: 60 }, 4);
    expect(
      state.options.map((options) => {
        const { maxFps, bitrate, keyframeIntervalMs } = options as { maxFps?: number; bitrate?: number; keyframeIntervalMs?: number };
        return { maxFps, bitrate, keyframeIntervalMs };
      }),
    ).toEqual([
      { maxFps: undefined, bitrate: 500_000, keyframeIntervalMs: 5_000 },
      { maxFps: undefined, bitrate: undefined, keyframeIntervalMs: undefined },
      { maxFps: 30, bitrate: 3_000_000, keyframeIntervalMs: 500 },
      { maxFps: 60, bitrate: 3_000_000, keyframeIntervalMs: 500 },
    ]);
  });

  it('drops a slow reader\'s stale GOP and resumes it at the next keyframe, never on an orphaned delta', async () => {
    const { handle, state } = videoHandle();
    const { stream } = await openStream(handle);
    const slow = stream.video({ codec: 'h264' }).getReader();
    const fast = stream.video({ codec: 'h264' }).getReader();
    const opened = [slow.read(), fast.read()];
    const push = await running(state);
    push(key(1, CONFIG));
    await Promise.all(opened);

    push(delta(2));
    push(delta(3));
    expect(await reads(fast, 2)).toEqual(['delta2', 'delta3']);
    push(key(4));
    push(delta(5));
    expect(await reads(slow, 2)).toEqual(['key4', 'delta5']);

    for (let n = 6; n < 80; n++) push(delta(n));
    const resumed = slow.read();
    await vi.waitFor(() => expect(state.starts).toBe(2));
    state.push!(delta(80));
    state.push!(key(81, { ...CONFIG, width: 8 }));
    expect(shape((await resumed).value)).toBe('key81+config');
    expect(shape((await fast.read()).value)).toBe('key81+config');
  });

  it('gives each reader its own bytes, closes on cancel without waiting for a slow stop, and stops before dispose', async () => {
    let release: () => void = () => undefined;
    const { handle, events, state } = videoHandle(() => new Promise<void>((resolve) => (release = resolve)));
    const { stream, close } = await openStream(handle);
    const one = stream.video({ codec: 'h264' }).getReader();
    const two = stream.video({ codec: 'h264' }).getReader();
    const opened = [one.read(), two.read()];
    (await running(state))(key(1, CONFIG));
    const [first, second] = await Promise.all(opened);
    first?.value?.data.fill(9);
    first?.value?.config?.description.fill(9);
    expect(second?.value?.data).toEqual(Uint8Array.of(1));
    expect(second?.value?.config?.description).toEqual(CONFIG.description);

    await one.cancel();
    await two.cancel();
    await vi.waitFor(() => expect(events).toEqual(['start', 'stop']));
    const closing = close();
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves dispose waits for the slow stop
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['start', 'stop']);
    release();
    await closing;
    expect(events).toEqual(['start', 'stop', 'stopped', 'dispose']);
  });

  it('errors with the signal\'s reason, waits for a fresh keyframe after the engine clears, and closes when the attempt ends', async () => {
    const { handle, state } = videoHandle();
    const { stream, endAttempt } = await openStream(handle);
    const controller = new AbortController();
    const aborted = stream.video({ codec: 'h264', signal: controller.signal }).getReader();
    const reader = stream.video({ codec: 'h264' }).getReader();
    const opened = [aborted.read(), reader.read()];
    const push = await running(state);
    push(key(1, CONFIG));
    await Promise.all(opened);
    const reason = new Error('viewer left');
    controller.abort(reason);
    await expect(aborted.read()).rejects.toBe(reason);

    push(delta(2));
    expect(await reads(reader, 1)).toEqual(['delta2']);
    const caughtUp = reader.read();
    state.clear?.();
    const late = stream.video({ codec: 'h264' }).getReader();
    const lateRead = late.read();
    push(delta(3));
    push(key(4));
    expect(shape((await lateRead).value)).toBe('key4+config');
    expect(shape((await caughtUp).value)).toBe('key4');
    expect(state.starts).toBe(1);

    endAttempt();
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    await vi.waitFor(() => expect(state.stops).toBe(1));
  });
  it('restarts a native video stream when the runner closes the app, so a reader gets a fresh keyframe', async () => {
    let closed: () => void = () => undefined;
    const { handle, state } = videoHandle();
    const { session, stream } = await openStream({ ...handle, closeApp: () => new Promise<void>((resolve) => (closed = resolve)) });
    const reader = stream.video({ codec: 'h264' }).getReader();
    const opened = reader.read();
    const push = await running(state);
    push(key(1, CONFIG));
    expect(shape((await opened).value)).toBe('key1+config');

    const closing = session.app.close(CLOSE);
    await vi.waitFor(() => expect(state.starts).toBe(2));
    closed();
    await closing;
    await vi.waitFor(() => expect(state.starts).toBe(3));
    const next = reader.read();
    state.push!(delta(2));
    state.push!(key(3, CONFIG));
    expect(shape((await next).value)).toBe('key3+config');
    expect(state.stops).toBe(2);
  });
});

const FFMPEG_SHA256: Readonly<Record<string, string>> = {
  'darwin-arm64': '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa',
  'darwin-x64': '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106',
  'linux-x64': 'bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa',
  'linux-arm64': '754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0',
  'win32-x64': '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77',
};

let ffmpeg = process.env['E2E_FFMPEG_PATH'] || 'ffmpeg';
const hasLocalX264 = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264') === true;

async function ensureX264Ffmpeg(): Promise<string> {
  if (spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264') === true) return ffmpeg;
  const platformKey = `${process.platform}-${process.arch}`;
  const expected = FFMPEG_SHA256[platformKey];
  if (expected === undefined) throw new Error(`no pinned ffmpeg build for ${platformKey}`);
  const dir = path.join(tmpdir(), 'e2e-test-ffmpeg-b6.1.1');
  const target = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (!existsSync(target)) {
    mkdirSync(dir, { recursive: true });
    const response = await fetch(`https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-${platformKey}.gz`);
    if (!response.ok) throw new Error(`ffmpeg download failed with ${String(response.status)}`);
    const compressed = Buffer.from(await response.arrayBuffer());
    const actual = createHash('sha256').update(compressed).digest('hex');
    if (actual !== expected) throw new Error(`ffmpeg checksum mismatch: expected ${expected}, got ${actual}`);
    const staging = `${target}.${String(process.pid)}.tmp`;
    writeFileSync(staging, gunzipSync(compressed));
    if (process.platform !== 'win32') chmodSync(staging, 0o755);
    renameSync(staging, target);
  }
  ffmpeg = target;
  process.env['E2E_FFMPEG_PATH'] = target;
  return target;
}

function jpeg(size: string, color: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    execFile(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', `color=${color}:size=${size}`, '-frames:v', '1', '-f', 'mjpeg', 'pipe:1'], { encoding: 'buffer' }, (error, stdout) => (error === null ? resolve(new Uint8Array(stdout)) : reject(error)));
  });
}

function decodes(chunks: readonly ScreenVideoChunk[]): Promise<{ readonly frames: number; readonly stderr: string }> {
  const parts: Uint8Array[] = [];
  for (const chunk of chunks) {
    if (chunk.config !== undefined) {
      const { description } = chunk.config;
      const spsLength = (description[6]! << 8) | description[7]!;
      const pps = description.subarray(8 + spsLength + 3);
      parts.push(Uint8Array.of(0, 0, 0, 1), description.subarray(8, 8 + spsLength), Uint8Array.of(0, 0, 0, 1), pps);
    }
    const view = new DataView(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
    for (let at = 0; at < chunk.data.byteLength; ) {
      const length = view.getUint32(at);
      parts.push(Uint8Array.of(0, 0, 0, 1), chunk.data.subarray(at + 4, at + 4 + length));
      at += 4 + length;
    }
  }
  return new Promise((resolve) => {
    const child = execFile(ffmpeg, ['-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0', '-f', 'framecrc', 'pipe:1'], { encoding: 'utf8' }, (_error, stdout, stderr) =>
      resolve({ frames: stdout.split('\n').filter((line) => line.startsWith('0,')).length, stderr }),
    );
    child.stdin?.end(Buffer.concat(parts));
  });
}

describe.skipIf(!hasLocalX264 && process.env['CI'] !== 'true')('screen.stream.video over live frames (real ffmpeg)', () => {
  const previousFfmpegPath = process.env['E2E_FFMPEG_PATH'];

  beforeAll(async () => {
    await ensureX264Ffmpeg();
  }, 60_000);

  afterAll(() => {
    if (previousFfmpegPath === undefined) delete process.env['E2E_FFMPEG_PATH'];
    else process.env['E2E_FFMPEG_PATH'] = previousFfmpegPath;
  });

  it('fails a live video at once, without throwing, when its frames already ended', async () => {
    const frames = createFrameCapture({ supported: () => true, start: async () => undefined, stop: async () => undefined });
    await frames.shutdown(CLOSE);
    const errors: unknown[] = [];
    const chunks: unknown[] = [];
    await frameEncoder(frames.route).start({ codec: 'h264', onChunk: (chunk) => chunks.push(chunk), onError: (cause) => errors.push(cause) }, CLOSE);
    expect(errors).toEqual([expect.objectContaining({ code: 'ENGINE_FAILURE', message: expect.stringContaining('live frames ended') })]);
    expect(chunks).toEqual([]);
  });

  it('encodes JPEG frames to decodable H.264, drops a cleared screen\'s frame, flushes a lone frame, and restarts on a new size', async () => {
    const [red, blue, wide] = await Promise.all([jpeg('64x48', 'red'), jpeg('64x48', 'blue'), jpeg('97x40', 'green')]);
    const state: { push: ((frame: EngineFrame) => void) | undefined; clear: (() => void) | undefined; stops: number } = { push: undefined, clear: undefined, stops: 0 };
    const handle: EngineSessionHandle = {
      startFrames: async ({ onFrame, onClear }) => {
        state.push = onFrame;
        state.clear = onClear;
      },
      stopFrames: async () => {
        state.push = undefined;
        state.stops += 1;
      },
      dispose: async () => undefined,
    };
    const { stream, close } = await openStream(handle);
    const reader = stream.video({ codec: 'h264', maxFps: 30 }).getReader();
    const first = reader.read();
    await vi.waitFor(() => expect(state.push).toBeDefined(), { timeout: 10_000 });
    const frame = (data: Uint8Array, width: number, height: number, scale = 2): EngineFrame => ({ data, mediaType: 'image/jpeg', width, height, scale, timestamp: Date.now() });

    state.push?.(frame(blue, 64, 48));
    state.clear?.();
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves the cleared screen's in-flight frame never reaches the reader
    expect(await Promise.race([first.then(() => 'chunk'), new Promise((resolve) => setTimeout(() => resolve('quiet'), 300))])).toBe('quiet');
    state.push?.(frame(red, 64, 48));
    const opened = (await first).value;
    expect(opened?.type).toBe('key');
    expect(opened?.config).toMatchObject({ codec: expect.stringMatching(/^avc1\.42/), width: 64, height: 48, scale: 2 });
    const chunks: ScreenVideoChunk[] = [opened!];

    state.push?.(frame(blue, 64, 48));
    const next = (await reader.read()).value!;
    chunks.push(next);
    expect(next.config).toBeUndefined();
    expect(await decodes(chunks)).toEqual({ frames: chunks.length, stderr: '' });

    state.push?.(frame(wide, 97, 40, 1));
    let resized = (await reader.read()).value!;
    while (resized.config === undefined) resized = (await reader.read()).value!;
    expect(resized).toMatchObject({ type: 'key', config: { width: 96, height: 40, scale: 96 / 97 } });

    await reader.cancel();
    await vi.waitFor(() => expect(state.stops).toBe(1), { timeout: 10_000 });
    await close();
  }, 30_000);
});
