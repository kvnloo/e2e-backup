
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { encodeSync } from '@swc/anyfiles-image';
import { describe, expect, it, vi } from 'vitest';
import type { EngineFrame } from '@e2e-dev/core/engine';
import { FrameStream, type FrameSource, type FrameTools } from '../../src/frame-stream.ts';
import { harness, openHandle, operation, testCall } from '../helpers/harness.ts';
import { observed } from '../helpers/engine.ts';

function image(width: number, height: number, format: 'png' | 'jpeg'): Uint8Array {
  return new Uint8Array(encodeSync({ width, height, data: new Uint8Array(width * height * 4).fill(255) }, { format }));
}

const isJpeg = (frame: EngineFrame): boolean => frame.data[0] === 0xff && frame.data[1] === 0xd8 && frame.data.at(-2) === 0xff && frame.data.at(-1) === 0xd9;

describe('live frames through the handle', () => {
  it('streams resized screenshots without touching the screen state refs live on, and stops idempotently', async () => {
    const h = harness();
    const png = image(200, 400, 'png');
    h.fake.respond('capture.screenshot', (args) => {
      writeFileSync((args as { path: string }).path, png);
      return { path: (args as { path: string }).path, logicalWidth: 100, logicalHeight: 200 };
    });
    await openHandle(h);
    await expect(h.handle.stopFrames!(testCall())).resolves.toBeUndefined();
    const node = await observed(h, 'About');
    const snapshots = h.fake.methods().filter((method) => method === 'capture.snapshot').length;

    const frames: EngineFrame[] = [];
    await h.handle.startFrames!({ onFrame: (frame) => frames.push(frame), maxLongSide: 100 }, testCall());
    await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });

    expect(frames.every(isJpeg)).toBe(true);
    expect(frames[0]).toMatchObject({ mediaType: 'image/jpeg', width: 50, height: 100, scale: 0.5 });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(snapshots);
    await expect(h.handle.perform!(node.ref, { kind: 'tap' }, operation())).resolves.toBeUndefined();

    await h.handle.stopFrames!(testCall());
    const stoppedAt = frames.length;
    await h.handle.stopFrames!(testCall());
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves no frame arrives after stopFrames
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(frames).toHaveLength(stoppedAt);
  });
});

interface FakeChild {
  readonly file: string;
  readonly args: readonly string[];
  readonly stdout: PassThrough;
  readonly stdin: PassThrough;
  readonly signals: string[];
  exit(code: number | null): void;
  readonly process: ChildProcess;
}

function fakeTools(
  onSpawn: (child: FakeChild) => void,
  { missing = [], starts = true, found = Promise.resolve() }: { missing?: readonly string[]; starts?: boolean | Promise<void>; found?: Promise<void> } = {},
): { tools: FrameTools; children: FakeChild[] } {
  const children: FakeChild[] = [];
  const tools: FrameTools = {
    find: async (tool) => {
      await found;
      return missing.includes(tool) ? undefined : `/bin/${tool}`;
    },
    spawn: (file, args) => {
      const emitter = new EventEmitter() as EventEmitter & { exitCode: number | null; signalCode: string | null; pid: number | undefined };
      const stdout = new PassThrough();
      const stdin = new PassThrough();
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
        stdin,
        kill: (signal: string) => {
          signals.push(signal);
          setImmediate(() => exit(null, signal));
          return true;
        },
      });
      if (starts !== false) {
        void (starts === true ? Promise.resolve() : starts).then(() =>
          setImmediate(() => {
            emitter.pid = 4242;
            emitter.emit('spawn');
          }),
        );
      }
      const child: FakeChild = { file, args, stdout, stdin, signals, exit: (code) => exit(code), process: emitter as unknown as ChildProcess };
      children.push(child);
      onSpawn(child);
      return child.process;
    },
    passthroughOption: async () => '-fps_mode',
  };
  return { tools, children };
}

function androidSource(shot = image(200, 400, 'png')): FrameSource & { readonly shots: () => number } {
  let shots = 0;
  return {
    platform: 'android',
    pixelUnits: false,
    local: () => ({ id: 'emulator-5554', simulator: false }),
    logicalLongSide: () => undefined,
    screenshot: async () => {
      shots += 1;
      return { data: shot, logicalLongSide: 200 };
    },
    shots: () => shots,
  };
}

function simulatorSource(): FrameSource & { readonly shots: () => number; readonly mostAtOnce: () => number } {
  const shot = image(200, 400, 'png');
  let shots = 0;
  let running = 0;
  let most = 0;
  return {
    platform: 'ios',
    pixelUnits: false,
    local: () => ({ id: 'SIM-UDID', simulator: true }),
    logicalLongSide: () => 200,
    screenshot: async () => {
      shots += 1;
      running += 1;
      most = Math.max(most, running);
      // oxlint-disable-next-line e2e/no-test-sleep -- fake slow screenshot, so overlapping captures would show in mostAtOnce
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      return { data: shot, logicalLongSide: 200 };
    },
    shots: () => shots,
    mostAtOnce: () => most,
  };
}

const frameDirs = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith('e2e-frames-'));

const isRecorder = (child: FakeChild): boolean => child.args.at(-1)?.includes('screenrecord') === true;
const isWm = (child: FakeChild): boolean => child.args.includes('wm size; wm density');
const isRemoteKill = (child: FakeChild): boolean => child.args.at(-1)?.startsWith('kill ') === true;

describe('Android screenrecord stream', () => {
  it('splits ffmpeg MJPEG across chunks into frames scaled by the display density, then kills every process and the remote screenrecord', async () => {
    const jpegs = [image(288, 640, 'jpeg'), image(288, 640, 'jpeg'), image(640, 288, 'jpeg')];
    const bytes = Buffer.concat([Buffer.from([0x00, 0xff, 0x12]), ...jpegs.map((jpeg) => Buffer.from(jpeg))]);
    const cuts = [1, 2, 3, 4, 20, jpegs[0]!.length + 2, jpegs[0]!.length + 3 + 1, bytes.length - 1];
    let queried = false;
    const { tools, children } = fakeTools((child) => {
      if (isWm(child)) {
        child.process.once('close', () => {
          queried = true;
        });
        setImmediate(() => {
          child.stdout.write('Physical size: 1080x2400\nPhysical density: 420\n');
          child.exit(0);
        });
      }
      if (isRecorder(child)) setImmediate(() => child.stdout.write('5309\n'));
    });
    const source = androidSource();
    const frames: EngineFrame[] = [];
    const stream = new FrameStream(source, tools);
    await stream.start({ onFrame: (frame) => frames.push(frame), maxLongSide: 640 }, new AbortController().signal);
    await vi.waitFor(() => expect(queried).toBe(true));

    const decoder = children.find((child) => child.args.includes('mjpeg'))!;
    for (const [at, end] of [0, ...cuts].map((cut, index, all) => [cut, all[index + 1] ?? bytes.length] as const)) decoder.stdout.write(bytes.subarray(at, end));
    await vi.waitFor(() => expect(frames).toHaveLength(3));

    expect(frames.map((frame) => [frame.width, frame.height])).toEqual([[288, 640], [288, 640], [640, 288]]);
    expect(frames.map((frame) => Buffer.from(frame.data).equals(Buffer.from(jpegs[frames.indexOf(frame)]!)))).toEqual([true, true, true]);
    expect(frames[0]!.scale).toBeCloseTo(0.7, 5);
    expect(source.shots()).toBe(0);

    await stream.stop();
    await stream.stop();
    const recorder = children.find(isRecorder)!;
    expect([recorder.signals, decoder.signals]).toEqual([['SIGTERM'], ['SIGTERM']]);
    expect(children.some((child) => child.args.at(-1) === 'kill 5309 2>/dev/null')).toBe(true);
  });

  it('holds decoded frames until the display density lookup answers, so the first frame is scaled', async () => {
    const jpeg = image(288, 640, 'jpeg');
    const { tools, children } = fakeTools((child) => {
      if (isRecorder(child)) setImmediate(() => child.stdout.write('5309\n'));
    });
    const frames: EngineFrame[] = [];
    const stream = new FrameStream(androidSource(), tools);
    await stream.start({ onFrame: (frame) => frames.push(frame) }, new AbortController().signal);
    const decoder = children.find((child) => child.args.includes('mjpeg'))!;
    decoder.stdout.write(jpeg);
    await vi.waitFor(() => expect(decoder.stdout.readableLength).toBe(0));
    expect(frames).toEqual([]);

    const wm = children.find(isWm)!;
    wm.stdout.write('Physical size: 1080x2400\nPhysical density: 420\n');
    wm.exit(0);
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]!.scale).toBeCloseTo(0.7, 5);
    await stream.stop();
  });

  it('falls back to screenshots when screenrecord ends before pushing a frame', async () => {
    const { tools, children } = fakeTools((child) => {
      if (isRecorder(child)) setTimeout(() => child.exit(0), 20);
    });
    const source = androidSource();
    const frames: EngineFrame[] = [];
    const stream = new FrameStream(source, tools);
    await stream.start({ onFrame: (frame) => frames.push(frame), maxFps: 20 }, new AbortController().signal);
    await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(3), { timeout: 5_000 });

    expect(frames.every(isJpeg)).toBe(true);
    expect(frames[0]).toMatchObject({ width: 200, height: 400, scale: 2 });
    const decoder = children.find((child) => child.args.includes('mjpeg'))!;
    expect(decoder.signals).toEqual(['SIGTERM']);
    await stream.stop();
  });

  it('rolls a start back when its call aborts before the processes run, killing each one that comes up after', async () => {
    let release = (): void => undefined;
    const starts = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { tools, children } = fakeTools(
      (child) => {
        if (isRecorder(child)) child.process.once('spawn', () => child.stdout.write('5309\n'));
        if (isRemoteKill(child)) setImmediate(() => child.exit(0));
      },
      { starts },
    );
    const frames: EngineFrame[] = [];
    const stream = new FrameStream(androidSource(), tools);
    const controller = new AbortController();
    const starting = stream.start({ onFrame: (frame) => frames.push(frame) }, controller.signal);
    await vi.waitFor(() => expect(children.filter((child) => isRecorder(child) || child.args.includes('mjpeg'))).toHaveLength(2));
    controller.abort();
    setTimeout(release, 20);

    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    const local = children.filter((child) => !isRemoteKill(child));
    expect(local.map((child) => child.signals)).toEqual(local.map(() => ['SIGTERM']));
    expect(children.filter(isRemoteKill).map((child) => child.args.at(-1))).toEqual(['kill 5309 2>/dev/null']);
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves a cancelled start pushes no late frame
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frames).toEqual([]);
  });

  it('waits on stop for the remote kill a recording that ended already started, and kills its pid once', async () => {
    const { tools, children } = fakeTools((child) => {
      if (isRecorder(child)) {
        setImmediate(() => child.stdout.write('5309\n'));
        setTimeout(() => {
          child.exit(1);
          children.find((each) => each.args.includes('mjpeg'))?.exit(0);
        }, 20);
      }
    });
    const stream = new FrameStream(androidSource(), tools);
    await stream.start({ onFrame: () => undefined }, new AbortController().signal);
    await vi.waitFor(() => expect(children.some(isRemoteKill)).toBe(true));

    let stopped = false;
    const stopping = stream.stop().then(() => {
      stopped = true;
    });
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves stop waits for the remote kill to exit
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    children.find(isRemoteKill)!.exit(0);
    await stopping;
    expect(children.filter(isRemoteKill)).toHaveLength(1);
  });
});

describe('remote device stream', () => {
  it('errors the stream once screenshots keep failing, as on a device that went away, and stops capturing', async () => {
    const gone = new Error('device disconnected');
    let shots = 0;
    const source: FrameSource = {
      platform: 'android',
      pixelUnits: false,
      local: () => undefined,
      logicalLongSide: () => undefined,
      screenshot: async () => {
        shots += 1;
        throw gone;
      },
    };
    const errors: unknown[] = [];
    const stream = new FrameStream(source, fakeTools(() => undefined).tools);
    await stream.start({ onFrame: () => undefined, onError: (cause) => errors.push(cause) }, new AbortController().signal);
    await vi.waitFor(() => expect(errors).toEqual([gone]), { timeout: 5_000 });
    expect(shots).toBe(5);
    await stream.stop();
  });
});

describe('iOS simulator stream', () => {
  it('starts nothing when the call aborts while the tools are looked up', async () => {
    let release = (): void => undefined;
    const found = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = frameDirs();
    const source = simulatorSource();
    const { tools, children } = fakeTools(() => undefined, { missing: ['idb'], found });
    const find = vi.fn(tools.find);
    const stream = new FrameStream(source, { ...tools, find });
    const controller = new AbortController();
    const starting = stream.start({ onFrame: () => undefined }, controller.signal);
    await vi.waitFor(() => expect(find).toHaveBeenCalled());
    controller.abort();
    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    release();

    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves a cancelled start spawns and captures nothing later
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(children).toEqual([]);
    expect(source.shots()).toBe(0);
    expect(frameDirs()).toEqual(before);
  });

  it('holds idb frames until the first screenshot tells the logical size, so they are scaled', async () => {
    let release = (): void => undefined;
    const answered = new Promise<void>((resolve) => {
      release = resolve;
    });
    const source: FrameSource = {
      platform: 'ios',
      pixelUnits: false,
      local: () => ({ id: 'SIM-UDID', simulator: true }),
      logicalLongSide: () => undefined,
      screenshot: async () => {
        await answered;
        return { data: image(200, 400, 'png'), logicalLongSide: 200 };
      },
    };
    const { tools, children } = fakeTools((child) => {
      if (child.file === '/bin/idb') setImmediate(() => child.stdout.write(image(200, 400, 'jpeg')));
    });
    const frames: EngineFrame[] = [];
    const stream = new FrameStream(source, tools);
    await stream.start({ onFrame: (frame) => frames.push(frame) }, new AbortController().signal);
    const idb = children.find((child) => child.file === '/bin/idb')!;
    await vi.waitFor(() => expect(idb.stdout.readableLength === 0 && idb.stdout.readableFlowing === true).toBe(true));
    expect(frames).toEqual([]);

    release();
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames.map((frame) => frame.scale)).toEqual([2, 2]);
    await stream.stop();
  });

  it('falls back to one screenshot loop when every simctl capture in flight fails at once', async () => {
    const before = frameDirs();
    const { tools, children } = fakeTools(
      (child) => {
        if (child.file === '/bin/simctl') setImmediate(() => child.exit(1));
      },
      { missing: ['idb'] },
    );
    const source = simulatorSource();
    const frames: EngineFrame[] = [];
    const stream = new FrameStream(source, tools);
    await stream.start({ onFrame: (frame) => frames.push(frame) }, new AbortController().signal);
    await vi.waitFor(() => expect(source.shots()).toBeGreaterThanOrEqual(4), { timeout: 5_000 });

    expect(children.filter((child) => child.file === '/bin/simctl').length).toBeGreaterThanOrEqual(3);
    expect(source.mostAtOnce()).toBe(1);
    expect(frames[0]).toMatchObject({ width: 200, height: 400, scale: 2 });
    await stream.stop();
    expect(frameDirs()).toEqual(before);
  });
});
