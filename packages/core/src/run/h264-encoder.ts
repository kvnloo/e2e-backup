import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EngineError, type EngineCall } from '../engine/contract.ts';
import { createAnnexBParser } from '../engine/h264.ts';
import type { EngineFrame, EngineVideoChunk, EngineVideoStreamOptions } from '../engine/index.ts';
import type { FrameStreamRoute, FrameSubscriber } from '../engine/surface.ts';
import { callAborted, raceAbort } from '../engine/timing.ts';
import { VIDEO_DEFAULT_BITRATE, VIDEO_DEFAULT_FPS, VIDEO_DEFAULT_KEYFRAME_MS } from '../engine/video-route.ts';
import { ConfigurationError } from '../internal/errors.ts';

const IDLE_REPEAT_MS = 40;
const PROBE_MS = 10_000;
const TERM_MS = 1_000;
const KILL_MS = 1_000;
const STAMPS_KEPT = 120;
const STDERR_TAIL = 2_000;
const BOUNDARY = 'e2eframe';

interface Ffmpeg {
  readonly path: string;
  readonly passthrough: '-fps_mode' | '-vsync';
}

export interface FrameEncoder {
  start(options: EngineVideoStreamOptions, call: EngineCall): Promise<void>;
  stop(call: EngineCall): Promise<void>;
}

export function frameEncoder(frames: FrameStreamRoute, env: Readonly<Record<string, string | undefined>> = process.env): FrameEncoder {
  let running: Encoding | undefined;
  return {
    async start(options, call) {
      const ffmpeg = await raceAbort(findFfmpeg(env), call.signal, 'finding ffmpeg for live video');
      if (running !== undefined) await raceAbort(running.close(), call.signal, 'stopping the previous live video encoder');
      if (call.signal.aborted) throw callAborted(call.signal, 'starting live video');
      running = new Encoding(ffmpeg, frames, options);
    },
    async stop(call) {
      const stopping = running;
      running = undefined;
      if (stopping !== undefined) await raceAbort(stopping.close(), call.signal, 'stopping the live video encoder');
    },
  };
}

const probes = new Map<string, Promise<Ffmpeg>>();

function findFfmpeg(env: Readonly<Record<string, string | undefined>>): Promise<Ffmpeg> {
  const configured = env['E2E_FFMPEG_PATH'];
  const path = configured === undefined || configured === '' ? 'ffmpeg' : configured;
  let probe = probes.get(path);
  if (probe === undefined) {
    const attempt = probeFfmpeg(path, configured !== undefined && configured !== '').catch((cause: unknown) => {
      if (probes.get(path) === attempt) probes.delete(path);
      throw cause;
    });
    probe = attempt;
    probes.set(path, probe);
  }
  return probe;
}

async function probeFfmpeg(path: string, configured: boolean): Promise<Ffmpeg> {
  const run = (args: readonly string[]): Promise<string | undefined> =>
    new Promise((resolve) => {
      execFile(path, args, { encoding: 'utf8', timeout: PROBE_MS, windowsHide: true }, (error, stdout) => resolve(error === null ? stdout : undefined));
    });
  const [encoders, version] = await Promise.all([run(['-hide_banner', '-encoders']), run(['-hide_banner', '-version'])]);
  if (encoders === undefined || !/\blibx264\b/.test(encoders)) {
    const where = configured ? `E2E_FFMPEG_PATH (${path}) is not` : 'there is no ffmpeg on PATH that is';
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `screen.stream.video() encodes live frames with ffmpeg, and ${where} built with libx264: install one or set E2E_FFMPEG_PATH`);
  }
  return { path, passthrough: passthroughOf(version ?? '') };
}

function passthroughOf(version: string): '-fps_mode' | '-vsync' {
  const release = /version n?(\d+)\.(\d+)/.exec(version);
  if (release === null) return '-fps_mode';
  const [major, minor] = [Number(release[1]), Number(release[2])];
  return major < 5 || (major === 5 && minor < 1) ? '-vsync' : '-fps_mode';
}

interface Shape {
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly sourceScale: number;
  readonly width: number;
  readonly height: number;
}

class Encoding {
  private readonly fps: number;
  private readonly intervalMs: number;
  private detach: () => void = () => undefined;
  private closed = false;
  private process: ChildProcess | undefined;
  private shape: Shape | undefined;
  private pending: EngineFrame | undefined;
  private last: Uint8Array | undefined;
  private writing = false;
  private repeated = true;
  private writtenAt = Number.NEGATIVE_INFINITY;
  private paceTimer: ReturnType<typeof setTimeout> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private stamps: number[] = [];
  private stamped = Number.NEGATIVE_INFINITY;
  private readonly exits = new Set<Promise<void>>();

  constructor(
    private readonly ffmpeg: Ffmpeg,
    frames: FrameStreamRoute,
    private readonly options: EngineVideoStreamOptions,
  ) {
    this.fps = options.maxFps ?? VIDEO_DEFAULT_FPS;
    this.intervalMs = 1000 / this.fps;
    const subscriber: FrameSubscriber = {
      maxFps: this.fps,
      maxLongSide: options.maxLongSide,
      frame: (frame) => {
        if (this.closed) return;
        this.pending = frame;
        this.pump();
      },
      clear: () => {
        if (this.closed) return;
        this.pending = undefined;
        this.stamps = [];
        clearTimeout(this.paceTimer);
        this.paceTimer = undefined;
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        this.retire();
        this.options.onClear?.();
      },
      end: (ended) => this.fail(ended?.failure ?? new EngineError('ENGINE_FAILURE', 'live frames ended under the live video encoder', { retryable: false })),
    };
    const detach = frames.attach(subscriber);
    this.detach = detach;
    if (this.closed) detach();
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.pending = undefined;
      clearTimeout(this.paceTimer);
      clearTimeout(this.idleTimer);
      this.detach();
      this.retire();
    }
    await settledWithin([...this.exits], TERM_MS + KILL_MS);
  }

  private fail(cause: unknown): void {
    if (this.closed) return;
    void this.close();
    this.options.onError?.(cause);
  }

  private pump(): void {
    if (this.closed || this.writing || this.pending === undefined) return;
    const waitMs = this.writtenAt + this.intervalMs - performance.now();
    if (waitMs > 0) {
      this.paceTimer ??= setTimeout(() => {
        this.paceTimer = undefined;
        this.pump();
      }, Math.ceil(waitMs));
      return;
    }
    const frame = this.pending;
    this.pending = undefined;
    const shape = shapeOf(frame, this.options.maxLongSide);
    if (this.process === undefined || !sameShape(this.shape, shape)) {
      this.retire();
      this.launch(shape);
    }
    this.repeated = false;
    this.write(frame.data, frame.timestamp);
  }

  private write(jpeg: Uint8Array, timestamp: number): void {
    const stdin = this.process?.stdin;
    if (stdin === null || stdin === undefined || !stdin.writable) return;
    this.last = jpeg;
    this.writing = true;
    this.writtenAt = performance.now();
    this.stamps.push(timestamp);
    if (this.stamps.length > STAMPS_KEPT) this.stamps.shift();
    clearTimeout(this.idleTimer);
    const part = Buffer.concat([Buffer.from(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${String(jpeg.byteLength)}\r\n\r\n`), jpeg, Buffer.from('\r\n')]);
    const owner = this.process;
    stdin.write(part, () => {
      if (owner !== this.process) return;
      this.writing = false;
      this.armIdle();
      this.pump();
    });
  }

  private armIdle(): void {
    if (this.repeated || this.closed) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      const last = this.last;
      if (this.writing || this.pending !== undefined || last === undefined) return;
      this.repeated = true;
      this.write(last, Date.now());
    }, Math.max(IDLE_REPEAT_MS, Math.ceil(this.intervalMs * 1.5)));
  }

  private launch(shape: Shape): void {
    this.shape = shape;
    this.stamps = [];
    const child = spawn(this.ffmpeg.path, encoderArgs(this.ffmpeg, shape, this.fps, this.options), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.process = child;
    const parser = createAnnexBParser({ scale: shape.sourceScale * (shape.width / shape.sourceWidth), onChunk: (chunk) => this.emit(child, chunk) });
    let stderr = '';
    child.stderr?.on('data', (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-STDERR_TAIL);
    });
    child.stdout?.on('data', (data: Buffer) => {
      if (child !== this.process) return;
      try {
        parser.push(data, Date.now());
      } catch (cause) {
        this.fail(cause);
      }
    });
    child.stdin?.on('error', () => undefined);
    const exited = new Promise<void>((resolve) => {
      const ended = (how: string): void => {
        resolve();
        if (child !== this.process || this.closed) return;
        this.fail(new EngineError('ENGINE_FAILURE', `the live video encoder (ffmpeg) ${how}${stderr.trim() === '' ? '' : `: ${stderr.trim()}`}`, { retryable: false }));
      };
      child.once('error', (cause) => ended(`failed: ${cause.message}`));
      child.once('close', (code, signal) => ended(signal === null ? `exited with ${String(code)}` : `was killed (${signal})`));
    });
    this.exits.add(exited);
    void exited.then(() => this.exits.delete(exited));
  }

  private retire(): void {
    const child = this.process;
    this.process = undefined;
    this.writing = false;
    this.last = undefined;
    if (child === undefined) return;
    child.stdin?.destroy();
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const term = setTimeout(() => {
      child.kill('SIGKILL');
    }, TERM_MS);
    term.unref();
    child.once('close', () => clearTimeout(term));
  }

  private emit(child: ChildProcess, chunk: EngineVideoChunk): void {
    if (child !== this.process || this.closed) return;
    const stamp = Math.max(this.stamped, this.stamps.shift() ?? chunk.timestamp);
    this.stamped = stamp;
    this.options.onChunk({ ...chunk, timestamp: stamp });
  }
}

async function settledWithin(work: readonly Promise<void>[], ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(work), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

function shapeOf(frame: EngineFrame, maxLongSide: number | undefined): Shape {
  const long = Math.max(frame.width, frame.height);
  const factor = maxLongSide !== undefined && long > maxLongSide ? maxLongSide / long : 1;
  const even = (size: number): number => Math.max(2, Math.floor((size * factor) / 2) * 2);
  return { sourceWidth: frame.width, sourceHeight: frame.height, sourceScale: frame.scale ?? 1, width: even(frame.width), height: even(frame.height) };
}

function sameShape(one: Shape | undefined, other: Shape): boolean {
  return one !== undefined && one.sourceWidth === other.sourceWidth && one.sourceHeight === other.sourceHeight && one.sourceScale === other.sourceScale && one.width === other.width && one.height === other.height;
}

function encoderArgs(ffmpeg: Ffmpeg, shape: Shape, fps: number, options: EngineVideoStreamOptions): string[] {
  const keyframeMs = options.keyframeIntervalMs ?? VIDEO_DEFAULT_KEYFRAME_MS;
  const gopFrames = Math.max(1, Math.round((keyframeMs / 1000) * fps));
  const bitrate = String(options.bitrate ?? VIDEO_DEFAULT_BITRATE);
  return [
    '-hide_banner', '-loglevel', 'error',
    '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0', '-threads', '1',
    '-use_wallclock_as_timestamps', '1', '-f', 'mpjpeg', '-i', 'pipe:0',
    '-threads', '1', ffmpeg.passthrough, 'passthrough',
    '-vf', `scale=${String(shape.width)}:${String(shape.height)}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'baseline', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-g', String(gopFrames), '-keyint_min', String(gopFrames), '-sc_threshold', '0',
    '-force_key_frames', `expr:if(isnan(prev_forced_t),1,gte(t-prev_forced_t,${String(keyframeMs / 1000)}))`,
    '-b:v', bitrate, '-maxrate', bitrate, '-bufsize', bitrate,
    '-flush_packets', '1', '-f', 'h264', 'pipe:1',
  ];
}
