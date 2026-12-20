/**
 * Live unmasked frames of a device screen, for `startFrames`. A local Android
 * device streams `screenrecord` H.264 through ffmpeg as MJPEG; a local iOS
 * simulator streams `idb video-stream` or loops `simctl io screenshot`; every
 * other device, and any of those whose tools are missing or fail, loops
 * agent-device's raw screenshot. None of it reads or changes the surface's
 * screen state or refs: frames are pixels only.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, mkdtempSync, statSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readImageInfo, resize } from '@swc/anyfiles-image';
import { EngineError, raceAbort, type EngineFrame, type EngineFramesOptions } from '@e2e-dev/core/engine';
import type { MobilePlatform } from './options.ts';
import { resolveAdbBinary } from './state/android.ts';

/** One raw screenshot of the device, through agent-device. */
export interface FrameShot {
  /** PNG bytes. */
  readonly data: Uint8Array;
  /** The screen's longer side in the surface's logical units, when the device reported it. */
  readonly logicalLongSide?: number | undefined;
  /** Image pixels per logical unit, when the device reported it. */
  readonly density?: number | undefined;
}

/** A device this machine drives directly: an adb serial, or a simulator UDID. */
export interface LocalDevice {
  readonly id: string;
  /** An iOS simulator, which `simctl` and `idb` capture; never set on Android. */
  readonly simulator: boolean;
}

/** What a frame stream reads the device through. */
export interface FrameSource {
  readonly platform: MobilePlatform;
  /** The device when this machine drives it directly; undefined behind a remote or provider daemon. */
  local(): LocalDevice | undefined;
  /** Logical units are the device's pixels (Android under `coordinates: 'px'`). */
  readonly pixelUnits: boolean;
  /** The screen's longer side in logical units, if the surface learned it already. */
  logicalLongSide(): number | undefined;
  /** One raw, unmasked screenshot that never touches the surface's screen state. */
  screenshot(signal: AbortSignal): Promise<FrameShot>;
}

/** The host tools a native capture runs. */
export interface FrameTools {
  /** The path of a tool, or undefined when it is not installed. */
  find(tool: 'adb' | 'ffmpeg' | 'idb' | 'simctl'): Promise<string | undefined>;
  /** Spawns a tool with piped stdout and ignored stderr. */
  spawn(file: string, args: readonly string[], stdin: 'pipe' | 'ignore'): ChildProcess;
  /** The option of the ffmpeg at `ffmpeg` that passes frame timestamps through: `-fps_mode` from 5.1, `-vsync` before. */
  passthroughOption(ffmpeg: string): Promise<'-fps_mode' | '-vsync'>;
}

/** How long a native stream may stay silent before a screenshot seeds the first frame: `screenrecord` waits for a repaint. */
const SEED_AFTER_MS = 200;
/** Gap between agent-device screenshots, so actions queued on the same daemon get their turn. */
const SHOT_GAP_MS = 50;
/** Longest pause between screenshot retries after failures. */
const MAX_BACKOFF_MS = 1_000;
/** Consecutive failed screenshots after which the last capture left gives up, as on a device that went away. */
const SHOT_FAILURES = 5;
/** A `screenrecord` run shorter than this that ends is a failure, not its time limit. */
const MIN_RECORD_RUN_MS = 5_000;
/** How long a stopped process gets after SIGTERM before SIGKILL, and after SIGKILL before it is left. */
const KILL_GRACE_MS = 1_000;
/** How long a stop waits for in-flight captures to settle. */
const STOP_TASKS_MS = 2_000;
/** How long a short device query, or one `simctl io screenshot`, may take. */
const QUERY_MS = 5_000;
/** How long a native stream may stay silent before a screenshot refreshes it: its decoder holds the last paint until the next one. */
const TAIL_REFRESH_MS = 1_000;
/** A JPEG larger than this in a pushed stream is garbage, and the splitter resyncs. */
const MAX_JPEG_BYTES = 32 * 1024 * 1024;
const JPEG_QUALITY = 80;

/** One live capture of a surface's screen, started and stopped any number of times, one run at a time. */
export class FrameStream {
  private run: Run | undefined;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly source: FrameSource,
    private readonly tools: FrameTools = hostTools,
  ) {}

  /** Starts pushing frames; resolves once a capture runs, and rolls back when `signal` aborts first. */
  async start(options: EngineFramesOptions, signal: AbortSignal): Promise<void> {
    await this.stop();
    if (signal.aborted) throw new EngineError('CANCELLED', 'starting live frames cancelled', { retryable: false });
    const run = new Run(options);
    this.run = run;
    try {
      await raceAbort(begin(run, this.source, this.tools), signal, 'starting live frames');
    } catch (cause) {
      if (this.run === run) this.run = undefined;
      await run.stop();
      throw cause;
    }
  }

  /** Stops the capture: no frame is pushed once called, and every process it spawned is gone or killed when it resolves. Idempotent. */
  async stop(): Promise<void> {
    const run = this.run;
    this.run = undefined;
    if (run !== undefined) {
      const stopping = run.stop().finally(() => {
        if (this.stopping === stopping) this.stopping = undefined;
      });
      this.stopping = stopping;
    }
    await this.stopping;
  }
}

/** One started capture: its processes, background work, and the order frames are pushed in. */
class Run {
  private readonly controller = new AbortController();
  private readonly children = new Set<ChildProcess>();
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly cleanups: (() => Promise<void> | void)[] = [];
  /** Cleanups registered once the stop began, which run at once. */
  private readonly late = new Set<Promise<void>>();
  /** When the newest pushed frame was captured; an older one arriving late is dropped. */
  private newest = -Infinity;
  /** Frames pushed so far. */
  pushed = 0;
  private failed = false;
  private stopping: Promise<void> | undefined;

  constructor(readonly options: EngineFramesOptions) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  /** Pushes a frame captured at `capturedAt`, unless the run stopped or a newer one went first. */
  push(frame: Omit<EngineFrame, 'mediaType' | 'timestamp'>, capturedAt: number): void {
    if (this.stopped || capturedAt < this.newest) return;
    this.newest = capturedAt;
    this.pushed += 1;
    try {
      this.options.onFrame({ ...frame, mediaType: 'image/jpeg', timestamp: capturedAt });
    } catch {
      // The contract says onFrame never throws; a capture must not die if it does.
    }
  }

  /** Reports a capture that cannot go on, once; the runner then stops the run. */
  fail(cause: unknown): void {
    if (this.stopped || this.failed) return;
    this.failed = true;
    this.options.onError?.(cause);
  }

  /** Spawns a process the run kills when it stops. */
  spawn(tools: FrameTools, file: string, args: readonly string[], stdin: 'pipe' | 'ignore'): ChildProcess {
    const child = tools.spawn(file, args, stdin);
    // An ENOENT or EPIPE is reported through the exit path; an unheard 'error' would crash the process.
    child.on('error', () => this.children.delete(child));
    child.stdin?.on('error', () => undefined);
    this.children.add(child);
    child.once('exit', () => this.children.delete(child));
    // `terminate` waits for a process still starting, so one spawned after the stop began dies too.
    if (this.stopped) void terminate(child);
    return child;
  }

  /** Runs background work the stop waits for, never rejecting. */
  task(work: () => Promise<unknown>): void {
    const pending = work().catch(() => undefined);
    this.tasks.add(pending);
    void pending.finally(() => this.tasks.delete(pending));
  }

  /** Registers cleanup the stop runs after every process ended; once the stop began, it runs at once and the stop still waits for it. */
  onStop(cleanup: () => Promise<void> | void): void {
    if (!this.stopped) {
      this.cleanups.push(cleanup);
      return;
    }
    const pending = cleanUp(cleanup);
    this.late.add(pending);
    void pending.finally(() => this.late.delete(pending));
  }

  /**
   * Stops the run: no frame is pushed once called. Kills every process,
   * waits a bounded time for background work, then runs the cleanups,
   * including any registered while it ran. Idempotent.
   */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      this.controller.abort();
      await Promise.all([...this.children].map((child) => terminate(child)));
      await settleWithin(Promise.allSettled(this.tasks), STOP_TASKS_MS);
      for (const cleanup of this.cleanups.splice(0)) await cleanUp(cleanup);
      while (this.late.size > 0) await Promise.all(this.late);
    })();
    return this.stopping;
  }
}

/** Runs one cleanup, never rejecting: cleanup is best effort, and a temp directory left goes with the system's temp cleanup. */
async function cleanUp(cleanup: () => Promise<void> | void): Promise<void> {
  try {
    await cleanup();
  } catch {
    // Best effort.
  }
}

/** Picks the capture for the device and starts it. */
async function begin(run: Run, source: FrameSource, tools: FrameTools): Promise<void> {
  const local = source.local();
  if (local !== undefined && source.platform === 'android') {
    const [adb, ffmpeg] = await Promise.all([tools.find('adb'), tools.find('ffmpeg')]);
    if (run.stopped) return;
    if (adb !== undefined && ffmpeg !== undefined) {
      const passthrough = await tools.passthroughOption(ffmpeg);
      if (run.stopped) return;
      await streamAndroid(run, source, tools, { serial: local.id, adb, ffmpeg, passthrough });
      return;
    }
  } else if (local?.simulator === true && source.platform === 'ios') {
    const [idb, simctl] = await Promise.all([tools.find('idb'), tools.find('simctl')]);
    if (run.stopped) return;
    if (idb !== undefined || simctl !== undefined) {
      await streamSimulator(run, source, tools, { udid: local.id, idb, simctl });
      return;
    }
  }
  screenshotLoop(run, source);
}

// ---- universal: agent-device screenshots ----

/**
 * Loops agent-device screenshots, one in flight, paced to `maxFps`. Works on
 * every device, local or remote. The last capture a run falls back to, so
 * after `SHOT_FAILURES` failures in a row it fails the run.
 */
function screenshotLoop(run: Run, source: FrameSource): void {
  captureLoop(run, {
    depth: 1,
    gapMs: SHOT_GAP_MS,
    capture: () => screenshotFrame(run, source),
    onFailures: { after: SHOT_FAILURES, giveUp: (cause) => run.fail(cause) },
  });
}

/** One agent-device screenshot as a JPEG frame, and the logical long side it reported. */
async function screenshotFrame(run: Run, source: FrameSource): Promise<Captured & { readonly logicalLongSide: number | undefined }> {
  const shot = await source.screenshot(run.signal);
  const image = await toJpeg(shot.data, run.options.maxLongSide);
  const logical = logicalLong(source, image.sourceLongSide, shot);
  return { image, logicalLongSide: logical };
}

/** The screen's long side in logical units: the device's pixels, else what the shot or the surface reported. */
function logicalLong(source: FrameSource, sourceLongSide: number, shot?: FrameShot): number | undefined {
  if (source.pixelUnits) return sourceLongSide;
  if (shot?.logicalLongSide !== undefined && shot.logicalLongSide > 0) return shot.logicalLongSide;
  if (shot?.density !== undefined && shot.density > 0) return sourceLongSide / shot.density;
  return source.logicalLongSide();
}

/** One captured image, ready to push. */
interface Captured {
  readonly image: JpegImage;
  /** Overrides the capture's long side in logical units; undefined pushes no scale. */
  readonly logicalLongSide?: number | undefined;
}

interface LoopOptions {
  /** How many captures may be in flight at once; their starts stay `1000 / maxFps` apart. */
  readonly depth: number;
  /** The least time between one capture ending and the next starting. */
  readonly gapMs: number;
  readonly capture: () => Promise<Captured>;
  /** After `after` consecutive failed captures, ends the loop and calls `giveUp` once with the last failure. */
  readonly onFailures?: { readonly after: number; readonly giveUp: (cause: unknown) => void };
}

/** Runs `capture` in a paced loop until the run stops, pushing each image in capture order. */
function captureLoop(run: Run, options: LoopOptions): void {
  const interval = run.options.maxFps === undefined || !(run.options.maxFps > 0) ? 0 : 1000 / run.options.maxFps;
  let next = 0;
  let failures = 0;
  let given = false;
  const worker = async (): Promise<void> => {
    while (!run.stopped && !given) {
      const wait = next - Date.now();
      next = Math.max(next, Date.now()) + interval;
      if (wait > 0 && !(await sleep(wait, run.signal))) return;
      const startedAt = Date.now();
      try {
        const captured = await options.capture();
        failures = 0;
        if (run.stopped || given) return;
        const { image } = captured;
        run.push(frameOf(image, captured.logicalLongSide), startedAt);
        if (!(await sleep(options.gapMs, run.signal))) return;
      } catch (cause) {
        // Another worker may have given up while this capture ran: one fallback, not one per worker.
        if (run.stopped || given) return;
        failures += 1;
        if (options.onFailures !== undefined && failures >= options.onFailures.after) {
          given = true;
          options.onFailures.giveUp(cause);
          return;
        }
        if (!(await sleep(Math.min(MAX_BACKOFF_MS, 100 * 2 ** Math.min(failures, 4)), run.signal))) return;
      }
    }
  };
  for (let at = 0; at < options.depth; at += 1) run.task(worker);
}

/** The frame of an image: its pixel size and its pixels per logical unit. */
function frameOf(image: JpegImage, logicalLongSide: number | undefined): Omit<EngineFrame, 'mediaType' | 'timestamp'> {
  const scale = logicalLongSide === undefined || !(logicalLongSide > 0) ? undefined : Math.max(image.width, image.height) / logicalLongSide;
  return { data: image.data, width: image.width, height: image.height, ...(scale === undefined ? {} : { scale }) };
}

// ---- Android: screenrecord H.264 through ffmpeg ----

interface AndroidTools {
  readonly serial: string;
  readonly adb: string;
  readonly ffmpeg: string;
  readonly passthrough: '-fps_mode' | '-vsync';
}

/**
 * Streams `screenrecord`'s H.264 through ffmpeg as MJPEG. `screenrecord`
 * stops on its own after its time limit (180 s on most versions); a run that
 * ends cleanly after pushing frames is restarted. One that fails to start,
 * ends early, or dies falls back to the screenshot loop for the rest of the run.
 */
async function streamAndroid(run: Run, source: FrameSource, tools: FrameTools, android: AndroidTools): Promise<void> {
  let logical: number | undefined;
  run.task(async () => {
    logical = await androidLogicalLongSide(run, tools, android, source.pixelUnits);
  });
  const remote = new RemoteRecorder(run, tools, android);
  let fellBack = false;
  const fallBack = (): void => {
    if (fellBack || run.stopped) return;
    fellBack = true;
    screenshotLoop(run, source);
  };
  const refresh = tailRefresh(run, source, () => !fellBack);
  const push = (image: JpegImage, capturedAt: number): void => {
    run.push(frameOf(image, logical ?? source.logicalLongSide()), capturedAt);
    refresh();
  };
  const record = (): Promise<void> =>
    recordOnce(run, tools, android, remote, push, (outcome) => {
      if (run.stopped) return;
      if (outcome.clean && outcome.pushed > 0 && outcome.ranMs >= MIN_RECORD_RUN_MS) {
        void record().catch(fallBack);
        return;
      }
      fallBack();
    });
  await record().catch(fallBack);
  if (run.stopped || fellBack) return;
  seed(run, source);
}

/**
 * The remote `screenrecord` of the current recording. Each pid is killed at
 * most once, since a second kill could hit a device process that reused it,
 * and the run's stop waits for every kill in flight.
 */
class RemoteRecorder {
  private pid: string | undefined;
  private killing: Promise<void> = Promise.resolve();

  constructor(
    private readonly run: Run,
    private readonly tools: FrameTools,
    private readonly android: AndroidTools,
  ) {
    run.onStop(() => this.kill());
  }

  /** Names the current recording's pid; one named after the stop began is killed at once. */
  set(pid: string | undefined): void {
    this.pid = pid;
    if (this.run.stopped) this.run.onStop(() => this.kill());
  }

  /** Kills the named screenrecord, if any, and resolves once every kill so far ended. */
  kill(): Promise<void> {
    const pid = this.pid;
    this.pid = undefined;
    if (pid !== undefined) {
      const kill = killRemote(this.tools, this.android, pid).catch(() => undefined);
      this.killing = Promise.all([this.killing, kill]).then(() => undefined);
    }
    return this.killing;
  }
}

/** How one `screenrecord` run ended. */
interface RecordOutcome {
  /** adb exited 0: the recording reached its time limit or the device ended it. */
  readonly clean: boolean;
  readonly pushed: number;
  readonly ranMs: number;
}

/** Spawns one `screenrecord` into ffmpeg; resolves once both run, and reports how they ended once both exited. */
async function recordOnce(
  run: Run,
  tools: FrameTools,
  android: AndroidTools,
  remote: RemoteRecorder,
  push: (image: JpegImage, capturedAt: number) => void,
  ended: (outcome: RecordOutcome) => void,
): Promise<void> {
  if (run.stopped) return;
  const { serial, adb, ffmpeg, passthrough } = android;
  const startedAt = Date.now();
  // `echo $$` names the remote shell, which `exec` turns into screenrecord, so the stop can kill exactly it.
  const recorder = run.spawn(tools, adb, ['-s', serial, 'exec-out', 'echo $$; exec screenrecord --output-format=h264 --bit-rate=4000000 -'], 'ignore');
  const decoder = run.spawn(tools, ffmpeg, ffmpegArgs(run.options, passthrough), 'pipe');
  let pushed = 0;
  const splitter = new JpegSplitter();
  decoder.stdout?.on('data', (chunk: Buffer) => {
    for (const image of splitter.push(chunk)) {
      pushed += 1;
      push(image, Date.now());
    }
  });
  let paused = false;
  const forward = (bytes: Buffer): void => {
    const stdin = decoder.stdin;
    if (stdin === null || stdin.write(bytes) || paused) return;
    // ffmpeg fell behind: hold adb's output until it drains, instead of buffering the stream in memory.
    paused = true;
    recorder.stdout?.pause();
    stdin.once('drain', () => {
      paused = false;
      recorder.stdout?.resume();
    });
  };
  let header: Buffer | undefined = Buffer.alloc(0);
  recorder.stdout?.on('data', (chunk: Buffer) => {
    if (header === undefined) {
      forward(chunk);
      return;
    }
    header = Buffer.concat([header, chunk]);
    const newline = header.indexOf(0x0a);
    if (newline < 0) return;
    const line = header.subarray(0, newline).toString('latin1').trim();
    remote.set(/^\d+$/.test(line) ? line : undefined);
    const rest = header.subarray(newline + 1);
    header = undefined;
    if (rest.length > 0) forward(rest);
  });
  recorder.stdout?.on('end', () => decoder.stdin?.end());
  const recorderExit = exited(recorder);
  const decoderExit = exited(decoder);
  run.task(() =>
    Promise.race([recorderExit.then(({ code }) => ({ recorder: code })), decoderExit.then(() => undefined)]).then(async (first) => {
      // ffmpeg flushes its last frames once adb's output ends; one that dies first, or outlives the grace, is ended here.
      if (first !== undefined) await settleWithin(decoderExit, KILL_GRACE_MS);
      await Promise.all([terminate(recorder), terminate(decoder)]);
      await remote.kill();
      ended({ clean: first?.recorder === 0, pushed, ranMs: Date.now() - startedAt });
    }),
  );
  const [recorderUp, decoderUp] = await Promise.all([spawned(recorder), spawned(decoder)]);
  if (!recorderUp || !decoderUp) {
    // The one that did start would otherwise run on with nothing to feed or read it.
    await Promise.all([recorderUp ? terminate(recorder) : undefined, decoderUp ? terminate(decoder) : undefined]);
    throw new EngineError('ENGINE_FAILURE', 'screenrecord or ffmpeg did not start', { retryable: false });
  }
}

/**
 * ffmpeg's arguments: raw H.264 in, MJPEG out at most `maxLongSide` on the
 * longer side (even, never upscaled) and at most `maxFps`. A single thread
 * on both ends: frame threading holds frames back, so a still screen's last
 * paints would not come out. `-fflags nobuffer` stops all output from this
 * input, so it stays off. `passthrough` is the ffmpeg's name for
 * `-fps_mode`, which ffmpeg before 5.1 calls `-vsync`.
 */
function ffmpegArgs({ maxLongSide, maxFps }: EngineFramesOptions, passthrough: '-fps_mode' | '-vsync'): string[] {
  const interval = maxFps !== undefined && maxFps > 0 ? 1 / maxFps : undefined;
  const args = ['-loglevel', 'error'];
  // The rate limit drops frames by wall time; raw H.264 carries no timestamps of its own.
  if (interval !== undefined) args.push('-use_wallclock_as_timestamps', '1');
  args.push('-probesize', '32', '-analyzeduration', '0', '-threads', '1', '-f', 'h264', '-i', 'pipe:0');
  const filters: string[] = [];
  // `select` passes or drops each frame as it comes; `fps` would hold one back and fill gaps with copies.
  if (interval !== undefined) filters.push(`select='isnan(prev_selected_t)+gte(t-prev_selected_t,${interval.toFixed(4)})'`);
  if (maxLongSide !== undefined && maxLongSide >= 2) {
    const most = Math.floor(maxLongSide / 2) * 2;
    filters.push(`scale='if(gt(iw,ih),trunc(min(${most},iw)/2)*2,-2)':'if(gt(iw,ih),-2,trunc(min(${most},ih)/2)*2)'`);
  }
  if (filters.length > 0) args.push('-vf', filters.join(','));
  // Wall-clock timestamps under the default constant rate would be padded with copies of each frame.
  if (interval !== undefined) args.push(passthrough, 'passthrough');
  args.push('-threads', '1', '-f', 'image2pipe', '-pix_fmt', 'yuvj420p', '-vcodec', 'mjpeg', '-q:v', '5', 'pipe:1');
  return args;
}

/** The screen's long side in logical units, from `wm size` and `wm density`: dp, or pixels under `coordinates: 'px'`. */
async function androidLogicalLongSide(run: Run, tools: FrameTools, { adb, serial }: AndroidTools, pixelUnits: boolean): Promise<number | undefined> {
  const child = run.spawn(tools, adb, ['-s', serial, 'shell', 'wm size; wm density'], 'ignore');
  const output = await collect(child, QUERY_MS);
  const size = /Override size:\s*(\d+)x(\d+)/.exec(output) ?? /Physical size:\s*(\d+)x(\d+)/.exec(output);
  const density = /Override density:\s*(\d+)/.exec(output) ?? /Physical density:\s*(\d+)/.exec(output);
  if (size === null) return undefined;
  const long = Math.max(Number(size[1]), Number(size[2]));
  if (pixelUnits) return long;
  if (density === null || !(Number(density[1]) > 0)) return undefined;
  return long / (Number(density[1]) / 160);
}

/** Kills the remote screenrecord, which an ended adb client leaves running until its next write. */
async function killRemote(tools: FrameTools, { adb, serial }: AndroidTools, pid: string): Promise<void> {
  const child = tools.spawn(adb, ['-s', serial, 'shell', `kill ${pid} 2>/dev/null`], 'ignore');
  child.on('error', () => undefined);
  await collect(child, KILL_GRACE_MS);
}

/** Seeds the first frame with a screenshot when a native stream stays silent: a still screen paints nothing to record. */
function seed(run: Run, source: FrameSource): void {
  run.task(async () => {
    if (!(await sleep(SEED_AFTER_MS, run.signal)) || run.pushed > 0) return;
    await pushScreenshot(run, source);
  });
}

/** Pushes one agent-device screenshot, stamped when it was asked for so a newer streamed frame wins. */
async function pushScreenshot(run: Run, source: FrameSource): Promise<void> {
  const startedAt = Date.now();
  const captured = await screenshotFrame(run, source);
  run.push(frameOf(captured.image, captured.logicalLongSide), startedAt);
}

/**
 * Arms a refresh on each streamed frame: after `TAIL_REFRESH_MS` without
 * another, while `active`, one screenshot shows the screen as it settled.
 * ffmpeg's H.264 parser emits a frame only once the next one starts, so a
 * burst's last paint would otherwise wait for the screen's next change.
 */
function tailRefresh(run: Run, source: FrameSource, active: () => boolean): () => void {
  let timer: NodeJS.Timeout | undefined;
  run.onStop(() => clearTimeout(timer));
  return () => {
    clearTimeout(timer);
    if (run.stopped) return;
    timer = setTimeout(() => {
      if (!run.stopped && active()) run.task(() => pushScreenshot(run, source));
    }, TAIL_REFRESH_MS);
    timer.unref();
  };
}

// ---- iOS simulator: idb video-stream, else simctl screenshots ----

interface SimulatorTools {
  readonly udid: string;
  readonly idb: string | undefined;
  readonly simctl: string | undefined;
}

/**
 * Streams a local simulator: `idb video-stream` MJPEG when idb is installed,
 * else `simctl io screenshot` JPEGs three in flight. A failing one falls back
 * to the next, down to the screenshot loop.
 */
async function streamSimulator(run: Run, source: FrameSource, tools: FrameTools, simulator: SimulatorTools): Promise<void> {
  // A simulator's screenshot has the pixels only; its logical size comes from the surface, else one agent-device shot.
  let logical = source.logicalLongSide();
  if (logical === undefined) {
    run.task(async () => {
      const startedAt = Date.now();
      const captured = await screenshotFrame(run, source);
      logical ??= captured.logicalLongSide;
      run.push(frameOf(captured.image, captured.logicalLongSide), startedAt);
    });
  }
  const scaled = (): number | undefined => logical ?? source.logicalLongSide();
  const simctlLoop = (): void => {
    if (run.stopped) return;
    if (simulator.simctl === undefined) return screenshotLoop(run, source);
    simctlScreenshots(run, tools, simulator.simctl, simulator.udid, scaled, () => screenshotLoop(run, source));
  };
  if (simulator.idb !== undefined) {
    const up = await idbStream(run, tools, simulator.idb, simulator.udid, scaled, simctlLoop);
    if (up || run.stopped) return;
  }
  simctlLoop();
}

/** Streams `idb video-stream` MJPEG; false when it did not start. `ended` runs when it dies while the run goes on. */
async function idbStream(run: Run, tools: FrameTools, idb: string, udid: string, logical: () => number | undefined, ended: () => void): Promise<boolean> {
  const fps = String(Math.max(1, Math.min(30, Math.round(run.options.maxFps ?? 30))));
  const child = run.spawn(tools, idb, ['video-stream', '--udid', udid, '--format', 'mjpeg', '--fps', fps], 'ignore');
  const splitter = new JpegSplitter();
  const fit = latestOnly(async (image: JpegImage, at: number) => {
    if (run.stopped) return;
    const sized = await fitJpeg(image, run.options.maxLongSide);
    run.push(frameOf(sized, logical()), at);
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    for (const image of splitter.push(chunk)) fit(image, Date.now());
  });
  if (!(await spawned(child))) return false;
  if (run.stopped) return true;
  void exited(child).then(() => {
    if (!run.stopped) ended();
  });
  return true;
}

/**
 * Loops `simctl io screenshot` into a private temp directory, three captures
 * in flight: each spends most of its time starting simctl. `failed` takes
 * over once after repeated failures; a wedged simulator fails each shot
 * after `QUERY_MS`.
 */
function simctlScreenshots(run: Run, tools: FrameTools, simctl: string, udid: string, logical: () => number | undefined, failed: () => void): void {
  if (run.stopped) return;
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-frames-'));
  run.onStop(() => rm(directory, { recursive: true, force: true }));
  let counter = 0;
  captureLoop(run, {
    depth: 3,
    gapMs: 0,
    capture: async () => {
      counter += 1;
      // Never `-`: simctl writes a file named `-`, not stdout.
      const file = path.join(directory, `${counter}.jpg`);
      try {
        const child = run.spawn(tools, simctl, ['io', udid, 'screenshot', '--type=jpeg', file], 'ignore');
        const exit = exited(child);
        if (!(await settleWithin(exit, QUERY_MS))) {
          await terminate(child);
          throw new EngineError('OPERATION_TIMEOUT', 'simctl screenshot timed out', { retryable: false });
        }
        const { code } = await exit;
        if (code !== 0) throw new EngineError('ENGINE_FAILURE', `simctl screenshot exited ${String(code)}`, { retryable: false });
        const image = await toJpeg(new Uint8Array(await readFile(file)), run.options.maxLongSide);
        return { image, logicalLongSide: logical() };
      } finally {
        await rm(file, { force: true });
      }
    },
    onFailures: { after: 2, giveUp: failed },
  });
}

// ---- images ----

/** A JPEG image and its pixel size. */
interface JpegImage {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/** A JPEG of `data` (PNG or JPEG) at most `maxLongSide` on its longer side, and the source's long side. */
async function toJpeg(data: Uint8Array, maxLongSide: number | undefined): Promise<JpegImage & { readonly sourceLongSide: number }> {
  const info = await readImageInfo(data);
  const sourceLongSide = Math.max(info.width, info.height);
  const target = fitted(info.width, info.height, maxLongSide);
  if (info.format === 'jpeg' && target.width === info.width && target.height === info.height) {
    return { data, width: info.width, height: info.height, sourceLongSide };
  }
  const encoded = await resize(data, { ...target, fit: 'fill', output: { format: 'jpeg', quality: JPEG_QUALITY } });
  return { data: new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength), ...target, sourceLongSide };
}

/** A pushed JPEG shrunk to `maxLongSide` when it is larger. */
async function fitJpeg(image: JpegImage, maxLongSide: number | undefined): Promise<JpegImage> {
  const target = fitted(image.width, image.height, maxLongSide);
  if (target.width === image.width && target.height === image.height) return image;
  const { data, width, height } = await toJpeg(image.data, maxLongSide);
  return { data, width, height };
}

/** The size that fits `maxLongSide` on the longer side, keeping the aspect ratio; never larger than the source. */
function fitted(width: number, height: number, maxLongSide: number | undefined): { width: number; height: number } {
  const long = Math.max(width, height);
  if (maxLongSide === undefined || !(maxLongSide > 0) || long <= maxLongSide) return { width, height };
  const factor = maxLongSide / long;
  return { width: Math.max(1, Math.round(width * factor)), height: Math.max(1, Math.round(height * factor)) };
}

/**
 * Splits a byte stream into the JPEG images in it, whatever the chunking:
 * marker segments are skipped by their length, so a thumbnail inside one
 * never ends the image early, and bytes between images are dropped.
 */
class JpegSplitter {
  private buffer: Buffer = Buffer.alloc(0);
  /** Whether `buffer` starts with an image's SOI. */
  private inImage = false;
  /** Where the scan resumes. */
  private at = 0;
  /** Inside entropy-coded data, after an SOS segment. */
  private inScan = false;
  private width = 0;
  private height = 0;

  push(chunk: Uint8Array): JpegImage[] {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const images: JpegImage[] = [];
    for (;;) {
      if (!this.inImage) {
        const soi = findSoi(this.buffer, this.at);
        if (soi < 0) {
          // Keep a trailing 0xFF 0xD8 that may be the start of the next image.
          const keep = Math.min(2, this.buffer.length);
          this.buffer = this.buffer.subarray(this.buffer.length - keep);
          this.at = 0;
          return images;
        }
        this.buffer = this.buffer.subarray(soi);
        this.inImage = true;
        this.inScan = false;
        this.at = 2;
        this.width = 0;
        this.height = 0;
      }
      const step = this.advance();
      if (step === 'more') {
        if (this.buffer.length <= MAX_JPEG_BYTES) return images;
        this.resync();
        continue;
      }
      if (step === 'done') {
        if (this.width > 0 && this.height > 0) images.push({ data: Uint8Array.prototype.slice.call(this.buffer, 0, this.at), width: this.width, height: this.height });
        this.buffer = this.buffer.subarray(this.at);
        this.inImage = false;
        this.at = 0;
        continue;
      }
      this.resync();
    }
  }

  /** Drops the current image and looks for the next SOI after its own. */
  private resync(): void {
    this.inImage = false;
    this.at = 1;
  }

  /** Walks the image from `at`: 'done' with `at` past its EOI, 'more' when the bytes run out, 'bad' on a broken structure. */
  private advance(): 'more' | 'done' | 'bad' {
    const bytes = this.buffer;
    for (;;) {
      if (this.inScan) {
        let at = this.at;
        while (at + 1 < bytes.length) {
          if (bytes[at] === 0xff && endsScan(bytes[at + 1]!)) break;
          at += 1;
        }
        this.at = at;
        if (at + 1 >= bytes.length) return 'more';
        this.inScan = false;
      }
      if (this.at + 1 >= bytes.length) return 'more';
      if (bytes[this.at] !== 0xff) return 'bad';
      const marker = bytes[this.at + 1]!;
      if (marker === 0xff) {
        this.at += 1;
        continue;
      }
      if (marker === 0xd9) {
        this.at += 2;
        return 'done';
      }
      if (marker === 0xd8) return 'bad';
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        this.at += 2;
        continue;
      }
      if (this.at + 3 >= bytes.length) return 'more';
      const length = bytes.readUInt16BE(this.at + 2);
      if (length < 2) return 'bad';
      const next = this.at + 2 + length;
      if (next > bytes.length) return 'more';
      if (isStartOfFrame(marker) && length >= 7) {
        this.height = bytes.readUInt16BE(this.at + 5);
        this.width = bytes.readUInt16BE(this.at + 7);
      }
      this.at = next;
      if (marker === 0xda) this.inScan = true;
    }
  }
}

/** The index of the next `FF D8 FF` (SOI, then a marker) at or after `from`; -1 when none. */
function findSoi(bytes: Buffer, from: number): number {
  let at = bytes.indexOf(0xff, from);
  while (at >= 0 && at + 2 < bytes.length) {
    if (bytes[at + 1] === 0xd8 && bytes[at + 2] === 0xff) return at;
    at = bytes.indexOf(0xff, at + 1);
  }
  return -1;
}

/** Whether `FF <marker>` inside entropy-coded data is a real marker: not a stuffed zero, a fill byte, or a restart marker. */
function endsScan(marker: number): boolean {
  if (marker === 0x00 || marker === 0xff) return false;
  return marker < 0xd0 || marker > 0xd7;
}

/** SOF0 to SOF15, leaving out DHT (C4), JPG (C8), and DAC (CC). */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

// ---- processes ----

/** Resolves when the process exits, with its code; at once when it already did or never started. */
function exited(child: ChildProcess): Promise<{ readonly code: number | null }> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve({ code: child.exitCode });
  return new Promise((resolve) => {
    child.once('exit', (code) => resolve({ code }));
    child.once('error', () => resolve({ code: null }));
  });
}

/** Whether the process started: true on 'spawn', false on 'error'. */
function spawned(child: ChildProcess): Promise<boolean> {
  if (child.pid !== undefined) return Promise.resolve(true);
  return new Promise((resolve) => {
    child.once('spawn', () => resolve(true));
    child.once('error', () => resolve(false));
  });
}

/**
 * Stops a process: SIGTERM, then SIGKILL after a grace period; resolves once
 * it exited or the second grace ran out. One still starting is waited for,
 * within the grace, so it cannot come up after its stop.
 */
async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (child.pid === undefined) {
    const up = spawned(child);
    if (!(await settleWithin(up, KILL_GRACE_MS)) || !(await up)) return;
  }
  const exit = exited(child);
  child.kill('SIGTERM');
  if (await settleWithin(exit, KILL_GRACE_MS)) return;
  child.kill('SIGKILL');
  await settleWithin(exit, KILL_GRACE_MS);
}

/** A short command's stdout, killed past `timeoutMs`; empty when it failed. */
async function collect(child: ChildProcess, timeoutMs: number): Promise<string> {
  const chunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
  if (!(await settleWithin(exited(child), timeoutMs))) await terminate(child);
  return Buffer.concat(chunks).toString('utf8');
}

/** Whether `promise` settled within `ms`. */
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits `ms`; false when `signal` aborted first. */
function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
    };
    const aborted = (): void => {
      done();
      resolve(false);
    };
    const timer = setTimeout(() => {
      done();
      resolve(true);
    }, ms);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

/** Runs `work` one call at a time, keeping only the newest call that arrives while one runs. */
function latestOnly<A extends unknown[]>(work: (...args: A) => Promise<void>): (...args: A) => void {
  let running = false;
  let waiting: A | undefined;
  const next = (args: A): void => {
    running = true;
    void work(...args)
      .catch(() => undefined)
      .finally(() => {
        running = false;
        const queued = waiting;
        waiting = undefined;
        if (queued !== undefined) next(queued);
      });
  };
  return (...args) => {
    if (running) waiting = args;
    else next(args);
  };
}

// ---- host tools ----

const found = new Map<string, Promise<string | undefined>>();
const passthroughs = new Map<string, Promise<'-fps_mode' | '-vsync'>>();

/** The host's tools: adb in agent-device's order, simctl through `xcrun --find`, the rest on PATH. Each lookup runs once per process. */
const hostTools: FrameTools = {
  find(tool) {
    let lookup = found.get(tool);
    if (lookup === undefined) {
      lookup = locate(tool).catch(() => undefined);
      found.set(tool, lookup);
    }
    return lookup;
  },
  spawn(file, args, stdin) {
    return spawn(file, args, { stdio: [stdin, 'pipe', 'ignore'] });
  },
  passthroughOption(ffmpeg) {
    let probe = passthroughs.get(ffmpeg);
    if (probe === undefined) {
      probe = new Promise((resolve) => {
        execFile(ffmpeg, ['-hide_banner', '-version'], { encoding: 'utf8', timeout: QUERY_MS }, (_error, stdout) => resolve(passthroughOf(stdout)));
      });
      passthroughs.set(ffmpeg, probe);
    }
    return probe;
  },
};

/** `-vsync` for an ffmpeg `-version` names as before 5.1 (Ubuntu 22.04 ships 4.4), else `-fps_mode`: a git build names no release and is newer. */
function passthroughOf(version: string): '-fps_mode' | '-vsync' {
  const release = /version n?(\d+)\.(\d+)/.exec(version);
  if (release === null) return '-fps_mode';
  const [major, minor] = [Number(release[1]), Number(release[2])];
  return major < 5 || (major === 5 && minor < 1) ? '-vsync' : '-fps_mode';
}

/** The path of `tool` on this host, or undefined when it is not installed. */
async function locate(tool: 'adb' | 'ffmpeg' | 'idb' | 'simctl'): Promise<string | undefined> {
  if (tool === 'simctl') {
    if (process.platform !== 'darwin') return undefined;
    const resolved = await new Promise<string>((resolve) => {
      execFile('xcrun', ['--find', 'simctl'], { encoding: 'utf8', timeout: QUERY_MS }, (error, stdout) => resolve(error === null ? stdout.trim() : ''));
    });
    return resolved !== '' && executable(resolved) ? resolved : undefined;
  }
  if (tool === 'adb') {
    const adb = resolveAdbBinary(process.env, process.platform);
    return path.isAbsolute(adb) ? adb : onPath(adb);
  }
  return onPath(process.platform === 'win32' ? `${tool}.exe` : tool);
}

/** The first executable file named `name` on PATH. */
function onPath(name: string): string | undefined {
  for (const directory of (process.env['PATH'] ?? '').split(path.delimiter)) {
    if (directory === '') continue;
    const candidate = path.join(directory, name);
    if (executable(candidate)) return candidate;
  }
  return undefined;
}

/** Whether `file` is a file this process may execute; a directory is not. */
function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
