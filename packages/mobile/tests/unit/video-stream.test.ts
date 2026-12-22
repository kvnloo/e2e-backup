import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineVideoChunk } from '@e2e-dev/core/engine';
import type { FrameTools } from '../../src/frame-stream.ts';
import { VideoStream, type VideoSource } from '../../src/video-stream.ts';

const SPS = hex('6742c016da0280bfe5c0440000030004000003007a3c58ba80');
const PPS = hex('68ce0fc8');
const IDR = Uint8Array.of(0x65, 0x88, 0x84, 0x21);
const SLICE = Uint8Array.of(0x41, 0x9a, 0x21, 0x6c);
const AUD = Uint8Array.of(0x09, 0xf0);
const STREAM = Buffer.concat([SPS, PPS, IDR, SLICE, AUD].flatMap((nal) => [Buffer.of(0, 0, 0, 1), Buffer.from(nal)]));
const DISPLAY = 'Physical size: 1080x2400\nPhysical density: 420\n    mOverrideDisplayInfo=DisplayInfo{"Built-in Screen", real 1080 x 2400, largest app 2400 x 2400}\n';
const ROTATED = 'Physical size: 1080x2400\nPhysical density: 420\nOverride density: 560\n    mOverrideDisplayInfo=DisplayInfo{"Built-in Screen", real 2400 x 1080, largest app 2400 x 2400}\n';

function hex(text: string): Uint8Array {
  return Uint8Array.from(text.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

interface FakeChild {
  readonly file: string;
  readonly args: readonly string[];
  readonly stdout: PassThrough;
  readonly signals: string[];
  exit(code: number | null): void;
}

function fakeTools(onSpawn: (child: FakeChild) => void, starts: (child: FakeChild) => Promise<void> = async () => undefined): { tools: FrameTools; children: FakeChild[] } {
  const children: FakeChild[] = [];
  const tools: FrameTools = {
    find: async (tool) => `/bin/${tool}`,
    spawn: (file, args) => {
      const emitter = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: string | null; pid: number | undefined };
      const stdout = new PassThrough();
      const signals: string[] = [];
      emitter.exitCode = null;
      emitter.signalCode = null;
      emitter.pid = undefined;
      const exit = (code: number | null, signal: string | null = null): void => {
        if (emitter.exitCode !== null || emitter.signalCode !== null) return;
        emitter.exitCode = code;
        emitter.signalCode = signal;
        stdout.end();
        emitter.emit('exit', code, signal);
        setImmediate(() => emitter.emit('close', code, signal));
      };
      Object.assign(emitter, {
        stdout,
        stdin: null,
        kill: (signal: string) => {
          signals.push(signal);
          setImmediate(() => exit(null, signal));
          return true;
        },
      });
      const child: FakeChild = { file, args, stdout, signals, exit: (code) => exit(code) };
      children.push(child);
      void starts(child).then(() =>
        setImmediate(() => {
          emitter.pid = 4242;
          emitter.emit('spawn');
        }),
      );
      onSpawn(child);
      return emitter as unknown as ChildProcess;
    },
    passthroughOption: async () => '-fps_mode',
  };
  return { tools, children };
}

const source: VideoSource = { pixelUnits: false, local: () => ({ id: 'emulator-5554', simulator: false }) };
const isRecorder = (child: FakeChild): boolean => child.args.at(-1)?.includes('screenrecord') === true;
const isRemoteKill = (child: FakeChild): boolean => child.args.at(-1)?.startsWith('kill ') === true;
const isQuery = (child: FakeChild): boolean => child.args.at(-1)?.startsWith('wm size') === true;
const scaled = (chunk: EngineVideoChunk): unknown => (chunk.config === undefined ? chunk.type : [chunk.type, Number(chunk.config.scale?.toFixed(3))]);

function device(child: FakeChild, display = DISPLAY): void {
  if (child.args.at(-1)?.startsWith('wm size') === true) {
    setImmediate(() => {
      child.stdout.write(display);
      child.exit(0);
    });
  }
  if (isRemoteKill(child)) setImmediate(() => child.exit(0));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Android native live video', () => {
  it('pushes screenrecord Annex-B as WebCodecs chunks without ffmpeg, then kills adb and the remote screenrecord once', async () => {
    const { tools, children } = fakeTools((child) => {
      device(child);
      if (isRecorder(child)) {
        setImmediate(() => {
          child.stdout.write(Buffer.concat([Buffer.from('5309\n'), STREAM.subarray(0, 3)]));
          for (const [at, end] of [[3, 9], [9, 31], [31, 40], [40, STREAM.length]] as const) child.stdout.write(STREAM.subarray(at, end));
        });
      }
    });
    const chunks: EngineVideoChunk[] = [];
    const stream = new VideoStream(source, tools);
    await stream.start({ codec: 'h264', onChunk: (chunk) => chunks.push(chunk), maxLongSide: 640, bitrate: 2_000_000 }, new AbortController().signal);
    await vi.waitFor(() => expect(chunks.map((chunk) => chunk.type)).toEqual(['key', 'delta']));

    const recorder = children.find(isRecorder)!;
    expect(recorder.args).toEqual(['-s', 'emulator-5554', 'exec-out', 'echo $$; exec screenrecord --output-format=h264 --bit-rate=2000000 --size=288x640 -']);
    expect(children.map((child) => child.file)).not.toContain('/bin/ffmpeg');
    const [key, delta] = chunks;
    expect(key).toMatchObject({ data: Uint8Array.of(0, 0, 0, 4, ...IDR), config: { codec: 'avc1.42C016', width: 640, height: 360 } });
    expect(key!.config!.scale).toBeCloseTo(0.7, 5);
    expect(key!.config!.description.subarray(0, 4)).toEqual(Uint8Array.of(1, 0x42, 0xc0, 0x16));
    expect(delta).toMatchObject({ data: Uint8Array.of(0, 0, 0, 4, ...SLICE) });
    expect(delta!.config).toBeUndefined();

    await stream.stop();
    await stream.stop();
    expect(recorder.signals).toEqual(['SIGTERM']);
    expect(children.filter(isRemoteKill).map((child) => child.args.at(-1))).toEqual(['kill 5309 2>/dev/null']);
  });

  it('pushes the last frame once screenrecord goes quiet, scaled by the size screenrecord actually encodes', async () => {
    const lone = Buffer.concat([hex('6742c01fd900b40a1b011000000300100000030320f1832480'), hex('68cb83cb20'), IDR].flatMap((nal) => [Buffer.of(0, 0, 0, 1), Buffer.from(nal)]));
    const { tools } = fakeTools((child) => {
      device(child, 'Physical size: 1440x2560\nPhysical density: 560\n');
      if (isRecorder(child)) setImmediate(() => child.stdout.write(Buffer.concat([Buffer.from('5309\n'), lone])));
    });
    const chunks: EngineVideoChunk[] = [];
    const stream = new VideoStream({ ...source, pixelUnits: true }, tools);
    await stream.start({ codec: 'h264', onChunk: (chunk) => chunks.push(chunk) }, new AbortController().signal);
    await vi.waitFor(() => expect(chunks).toHaveLength(1));
    expect(chunks[0]).toMatchObject({ type: 'key', config: { width: 720, height: 1280, scale: 0.5 } });
    await stream.stop();
  });

  it('restarts a long screenrecord run that ended cleanly at the display size read again, clearing readers when it changed, and errors the stream when one ends early', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { tools, children } = fakeTools((child) => {
      device(child, children.filter(isQuery).length > 1 ? ROTATED : DISPLAY);
      if (isRecorder(child)) setImmediate(() => child.stdout.write(Buffer.concat([Buffer.from(`${String(5300 + children.length)}\n`), STREAM])));
    });
    const events: unknown[] = [];
    const errors: unknown[] = [];
    const stream = new VideoStream(source, tools);
    await stream.start({ codec: 'h264', maxLongSide: 640, onChunk: (chunk) => events.push(scaled(chunk)), onClear: () => events.push('clear'), onError: (cause) => errors.push(cause) }, new AbortController().signal);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(children.find(isRecorder)!.args.at(-1)).toBe('echo $$; exec screenrecord --output-format=h264 --bit-rate=1500000 --size=288x640 -');

    vi.setSystemTime(Date.now() + 6_000);
    children.find(isRecorder)!.exit(0);
    await vi.waitFor(() => expect(events).toEqual([['key', 0.7], 'delta', 'clear', ['key', 0.933], 'delta']));
    expect(children.filter(isRecorder)[1]!.args.at(-1)).toBe('echo $$; exec screenrecord --output-format=h264 --bit-rate=1500000 --size=640x288 -');
    expect(errors).toEqual([]);

    children.filter(isRecorder)[1]!.exit(0);
    await vi.waitFor(() => expect(errors).toEqual([expect.objectContaining({ code: 'ENGINE_FAILURE' })]));
    expect(children.filter(isRecorder)).toHaveLength(2);
    await stream.stop();
  });

  it('restarts screenrecord on a fresh keyframe when bytes after an idle flush continue a cut NAL instead of opening one', async () => {
    const opening = Buffer.concat([Buffer.from('5309\n'), ...[SPS, PPS].flatMap((nal) => [Buffer.of(0, 0, 0, 1), Buffer.from(nal)]), Buffer.of(0, 0, 0, 1), Buffer.from(IDR.subarray(0, 2))]);
    const { tools, children } = fakeTools((child) => {
      device(child);
      if (!isRecorder(child)) return;
      const first = children.filter(isRecorder).length === 1;
      setImmediate(() => child.stdout.write(first ? opening : Buffer.concat([Buffer.from('5310\n'), STREAM])));
    });
    const events: unknown[] = [];
    const errors: unknown[] = [];
    const stream = new VideoStream(source, tools);
    await stream.start({ codec: 'h264', onChunk: (chunk) => events.push(scaled(chunk)), onClear: () => events.push('clear'), onError: (cause) => errors.push(cause) }, new AbortController().signal);
    await vi.waitFor(() => expect(events).toEqual([['key', 0.7]]));

    const recorder = children.find(isRecorder)!;
    recorder.stdout.write(Buffer.concat([Buffer.from(IDR.subarray(2)), Buffer.of(0, 0, 0, 1), Buffer.from(SLICE), Buffer.of(0, 0, 0, 1), Buffer.from(AUD)]));
    await vi.waitFor(() => expect(events).toEqual([['key', 0.7], 'clear', ['key', 0.7], 'delta']));
    expect(recorder.signals).toEqual(['SIGTERM']);
    expect(children.filter(isRecorder)).toHaveLength(2);
    expect(errors).toEqual([]);
    await stream.stop();
  });

  it('rolls a start back when its call aborts before screenrecord runs, killing adb and the remote pid it reports after', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { tools, children } = fakeTools(
      device,
      async (child) => {
        if (!isRecorder(child)) return;
        await gate;
        setImmediate(() => child.stdout.write('5309\n'));
      },
    );
    const chunks: EngineVideoChunk[] = [];
    const stream = new VideoStream(source, tools);
    const controller = new AbortController();
    const starting = stream.start({ codec: 'h264', onChunk: (chunk) => chunks.push(chunk) }, controller.signal);
    await vi.waitFor(() => expect(children.some(isRecorder)).toBe(true));
    controller.abort();
    setImmediate(release);

    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(children.find(isRecorder)!.signals).toEqual(['SIGTERM']);
    expect(children.filter(isRemoteKill).map((child) => child.args.at(-1))).toEqual(['kill 5309 2>/dev/null']);
    expect(chunks).toEqual([]);
  });
});
