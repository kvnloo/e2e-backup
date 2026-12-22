
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, mkdtempSync, statSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readImageInfo, resize } from '@swc/anyfiles-image';
import { EngineError, raceAbort, type EngineFrame, type EngineFramesOptions } from '@e2e-dev/core/engine';
import type { MobilePlatform } from './options.ts';
import { resolveAdbBinary } from './state/android.ts';

export interface FrameShot {
  readonly data: Uint8Array;
  readonly logicalLongSide?: number | undefined;
  readonly density?: number | undefined;
}

export interface LocalDevice {
  readonly id: string;
  readonly simulator: boolean;
}

export interface FrameSource {
  readonly platform: MobilePlatform;
  local(): LocalDevice | undefined;
  readonly pixelUnits: boolean;
  logicalLongSide(): number | undefined;
  screenshot(signal: AbortSignal): Promise<FrameShot>;
}

export interface FrameTools {
  find(tool: 'adb' | 'ffmpeg' | 'idb' | 'simctl'): Promise<string | undefined>;
  spawn(file: string, args: readonly string[], stdin: 'pipe' | 'ignore'): ChildProcess;
  passthroughOption(ffmpeg: string): Promise<'-fps_mode' | '-vsync'>;
}

const SEED_AFTER_MS = 200;
const SHOT_GAP_MS = 50;
const MAX_BACKOFF_MS = 1_000;
const SHOT_FAILURES = 5;
const MIN_RECORD_RUN_MS = 5_000;
const KILL_GRACE_MS = 1_000;
const STOP_TASKS_MS = 2_000;
const QUERY_MS = 5_000;
const TAIL_REFRESH_MS = 1_000;
const MAX_JPEG_BYTES = 32 * 1024 * 1024;
const JPEG_QUALITY = 80;

export class FrameStream {
  private run: Run | undefined;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly source: FrameSource,
    private readonly tools: FrameTools = hostTools,
  ) {}

  async start(options: EngineFramesOptions, signal: AbortSignal): Promise<void> {
    await this.stop();
    if (signal.aborted) throw new EngineError('CANCELLED', 'starting live frames cancelled', { retryable: false });
    const run = new Run(options);
    this.run = run;
    try {
      await raceAbort(begin(run, this.source, this.tools), signal, 'starting live frames');
    } catch (cause) {
      if (this.run === run) await this.stop();
      else await run.stop();
      throw cause;
    }
  }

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

class Run {
  private readonly controller = new AbortController();
  private readonly children = new Set<ChildProcess>();
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly cleanups: (() => Promise<void> | void)[] = [];
  private readonly late = new Set<Promise<void>>();
  private newest = -Infinity;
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

  push(frame: Omit<EngineFrame, 'mediaType' | 'timestamp'>, capturedAt: number): void {
    if (this.stopped || capturedAt < this.newest) return;
    this.newest = capturedAt;
    this.pushed += 1;
    try {
      this.options.onFrame({ ...frame, mediaType: 'image/jpeg', timestamp: capturedAt });
    } catch {
    }
  }

  fail(cause: unknown): void {
    if (this.stopped || this.failed) return;
    this.failed = true;
    this.options.onError?.(cause);
  }

  spawn(tools: FrameTools, file: string, args: readonly string[], stdin: 'pipe' | 'ignore'): ChildProcess {
    const child = tools.spawn(file, args, stdin);
    child.on('error', () => this.children.delete(child));
    child.stdin?.on('error', () => undefined);
    this.children.add(child);
    child.once('exit', () => this.children.delete(child));
    if (this.stopped) void terminate(child);
    return child;
  }

  task(work: () => Promise<unknown>): void {
    const pending = work().catch(() => undefined);
    this.tasks.add(pending);
    void pending.finally(() => this.tasks.delete(pending));
  }

  onStop(cleanup: () => Promise<void> | void): void {
    if (!this.stopped) {
      this.cleanups.push(cleanup);
      return;
    }
    const pending = cleanUp(cleanup);
    this.late.add(pending);
    void pending.finally(() => this.late.delete(pending));
  }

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

async function cleanUp(cleanup: () => Promise<void> | void): Promise<void> {
  try {
    await cleanup();
  } catch {
  }
}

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

function screenshotLoop(run: Run, source: FrameSource): void {
  captureLoop(run, {
    depth: 1,
    gapMs: SHOT_GAP_MS,
    capture: () => screenshotFrame(run, source),
    onFailures: { after: SHOT_FAILURES, giveUp: (cause) => run.fail(cause) },
  });
}

async function screenshotFrame(run: Run, source: FrameSource): Promise<Captured & { readonly logicalLongSide: number | undefined }> {
  const shot = await source.screenshot(run.signal);
  const image = await toJpeg(shot.data, run.options.maxLongSide);
  const logical = logicalLong(source, image.sourceLongSide, shot);
  return { image, logicalLongSide: logical };
}

function logicalLong(source: FrameSource, sourceLongSide: number, shot?: FrameShot): number | undefined {
  if (source.pixelUnits) return sourceLongSide;
  if (shot?.logicalLongSide !== undefined && shot.logicalLongSide > 0) return shot.logicalLongSide;
  if (shot?.density !== undefined && shot.density > 0) return sourceLongSide / shot.density;
  return source.logicalLongSide();
}

interface Captured {
  readonly image: JpegImage;
  readonly logicalLongSide?: number | undefined;
}

interface LoopOptions {
  readonly depth: number;
  readonly gapMs: number;
  readonly capture: () => Promise<Captured>;
  readonly onFailures?: { readonly after: number; readonly giveUp: (cause: unknown) => void };
}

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

function frameOf(image: JpegImage, logicalLongSide: number | undefined): Omit<EngineFrame, 'mediaType' | 'timestamp'> {
  const scale = logicalLongSide === undefined || !(logicalLongSide > 0) ? undefined : Math.max(image.width, image.height) / logicalLongSide;
  return { data: image.data, width: image.width, height: image.height, ...(scale === undefined ? {} : { scale }) };
}

interface AndroidTools {
  readonly serial: string;
  readonly adb: string;
  readonly ffmpeg: string;
  readonly passthrough: '-fps_mode' | '-vsync';
}

interface ScaleGate {
  readonly ready: Promise<void>;
  logical(): number | undefined;
  push(image: JpegImage, capturedAt: number): void;
}

function scaleGate(run: Run, lookup: (() => Promise<number | undefined>) | undefined, fallback: () => number | undefined): ScaleGate {
  let found: number | undefined;
  let settled = lookup === undefined;
  let held: { readonly image: JpegImage; readonly capturedAt: number } | undefined;
  const logical = (): number | undefined => found ?? fallback();
  const publish = (image: JpegImage, capturedAt: number): void => run.push(frameOf(image, logical()), capturedAt);
  const ready =
    lookup === undefined
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          run.task(async () => {
            try {
              await settleWithin(
                lookup().then((value) => {
                  found ??= value;
                }),
                QUERY_MS,
              );
            } finally {
              settled = true;
              resolve();
              const frame = held;
              held = undefined;
              if (frame !== undefined) publish(frame.image, frame.capturedAt);
            }
          });
        });
  return {
    ready,
    logical,
    push(image, capturedAt) {
      if (settled) publish(image, capturedAt);
      else held = { image, capturedAt };
    },
  };
}

async function streamAndroid(run: Run, source: FrameSource, tools: FrameTools, android: AndroidTools): Promise<void> {
  const gate = scaleGate(run, () => androidLogicalLongSide(run, tools, android, source.pixelUnits), () => source.logicalLongSide());
  const remote = new RemoteRecorder(run, tools, android);
  let fellBack = false;
  const fallBack = (): void => {
    if (fellBack || run.stopped) return;
    fellBack = true;
    screenshotLoop(run, source);
  };
  const refresh = tailRefresh(run, source, () => !fellBack);
  const push = (image: JpegImage, capturedAt: number): void => {
    gate.push(image, capturedAt);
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

  set(pid: string | undefined): void {
    this.pid = pid;
    if (this.run.stopped) this.run.onStop(() => this.kill());
  }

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

interface RecordOutcome {
  readonly clean: boolean;
  readonly pushed: number;
  readonly ranMs: number;
}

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
      if (first !== undefined) await settleWithin(decoderExit, KILL_GRACE_MS);
      await Promise.all([terminate(recorder), terminate(decoder)]);
      await remote.kill();
      ended({ clean: first?.recorder === 0, pushed, ranMs: Date.now() - startedAt });
    }),
  );
  const [recorderUp, decoderUp] = await Promise.all([spawned(recorder), spawned(decoder)]);
  if (!recorderUp || !decoderUp) {
    await Promise.all([recorderUp ? terminate(recorder) : undefined, decoderUp ? terminate(decoder) : undefined]);
    throw new EngineError('ENGINE_FAILURE', 'screenrecord or ffmpeg did not start', { retryable: false });
  }
}

function ffmpegArgs({ maxLongSide, maxFps }: EngineFramesOptions, passthrough: '-fps_mode' | '-vsync'): string[] {
  const interval = maxFps !== undefined && maxFps > 0 ? 1 / maxFps : undefined;
  const args = ['-loglevel', 'error'];
  if (interval !== undefined) args.push('-use_wallclock_as_timestamps', '1');
  args.push('-probesize', '32', '-analyzeduration', '0', '-threads', '1', '-f', 'h264', '-i', 'pipe:0');
  const filters: string[] = [];
  if (interval !== undefined) filters.push(`select='isnan(prev_selected_t)+gte(t-prev_selected_t,${interval.toFixed(4)})'`);
  if (maxLongSide !== undefined && maxLongSide >= 2) {
    const most = Math.floor(maxLongSide / 2) * 2;
    filters.push(`scale='if(gt(iw,ih),trunc(min(${most},iw)/2)*2,-2)':'if(gt(iw,ih),-2,trunc(min(${most},ih)/2)*2)'`);
  }
  if (filters.length > 0) args.push('-vf', filters.join(','));
  if (interval !== undefined) args.push(passthrough, 'passthrough');
  args.push('-threads', '1', '-f', 'image2pipe', '-pix_fmt', 'yuvj420p', '-vcodec', 'mjpeg', '-q:v', '5', 'pipe:1');
  return args;
}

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

export async function killRemote(tools: FrameTools, { adb, serial }: Pick<AndroidTools, 'adb' | 'serial'>, pid: string): Promise<void> {
  const child = tools.spawn(adb, ['-s', serial, 'shell', `kill ${pid} 2>/dev/null`], 'ignore');
  child.on('error', () => undefined);
  await collect(child, KILL_GRACE_MS);
}

function seed(run: Run, source: FrameSource): void {
  run.task(async () => {
    if (!(await sleep(SEED_AFTER_MS, run.signal)) || run.pushed > 0) return;
    await pushScreenshot(run, source);
  });
}

async function pushScreenshot(run: Run, source: FrameSource): Promise<void> {
  const startedAt = Date.now();
  const captured = await screenshotFrame(run, source);
  run.push(frameOf(captured.image, captured.logicalLongSide), startedAt);
}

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

interface SimulatorTools {
  readonly udid: string;
  readonly idb: string | undefined;
  readonly simctl: string | undefined;
}

async function streamSimulator(run: Run, source: FrameSource, tools: FrameTools, simulator: SimulatorTools): Promise<void> {
  const initial = source.logicalLongSide();
  const lookup = async (): Promise<number | undefined> => {
    const startedAt = Date.now();
    const captured = await screenshotFrame(run, source);
    run.push(frameOf(captured.image, captured.logicalLongSide), startedAt);
    return captured.logicalLongSide;
  };
  const gate = scaleGate(run, initial === undefined ? lookup : undefined, () => initial ?? source.logicalLongSide());
  const simctlLoop = (): void => {
    if (run.stopped) return;
    if (simulator.simctl === undefined) return screenshotLoop(run, source);
    simctlScreenshots(run, tools, simulator.simctl, simulator.udid, gate, () => screenshotLoop(run, source));
  };
  if (simulator.idb !== undefined) {
    const up = await idbStream(run, tools, simulator.idb, simulator.udid, gate, simctlLoop);
    if (up || run.stopped) return;
  }
  simctlLoop();
}

async function idbStream(run: Run, tools: FrameTools, idb: string, udid: string, gate: ScaleGate, ended: () => void): Promise<boolean> {
  const fps = String(Math.max(1, Math.min(30, Math.round(run.options.maxFps ?? 30))));
  const child = run.spawn(tools, idb, ['video-stream', '--udid', udid, '--format', 'mjpeg', '--fps', fps], 'ignore');
  const splitter = new JpegSplitter();
  const fit = latestOnly(async (image: JpegImage, at: number) => {
    if (run.stopped) return;
    const sized = await fitJpeg(image, run.options.maxLongSide);
    gate.push(sized, at);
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

function simctlScreenshots(run: Run, tools: FrameTools, simctl: string, udid: string, gate: ScaleGate, failed: () => void): void {
  if (run.stopped) return;
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-frames-'));
  run.onStop(() => rm(directory, { recursive: true, force: true }));
  let counter = 0;
  captureLoop(run, {
    depth: 3,
    gapMs: 0,
    capture: async () => {
      counter += 1;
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
        await gate.ready;
        return { image, logicalLongSide: gate.logical() };
      } finally {
        await rm(file, { force: true });
      }
    },
    onFailures: { after: 2, giveUp: failed },
  });
}

interface JpegImage {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
}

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

async function fitJpeg(image: JpegImage, maxLongSide: number | undefined): Promise<JpegImage> {
  const target = fitted(image.width, image.height, maxLongSide);
  if (target.width === image.width && target.height === image.height) return image;
  const { data, width, height } = await toJpeg(image.data, maxLongSide);
  return { data, width, height };
}

function fitted(width: number, height: number, maxLongSide: number | undefined): { width: number; height: number } {
  const long = Math.max(width, height);
  if (maxLongSide === undefined || !(maxLongSide > 0) || long <= maxLongSide) return { width, height };
  const factor = maxLongSide / long;
  return { width: Math.max(1, Math.round(width * factor)), height: Math.max(1, Math.round(height * factor)) };
}

class JpegSplitter {
  private buffer: Buffer = Buffer.alloc(0);
  private inImage = false;
  private at = 0;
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

  private resync(): void {
    this.inImage = false;
    this.at = 1;
  }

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

function findSoi(bytes: Buffer, from: number): number {
  let at = bytes.indexOf(0xff, from);
  while (at >= 0 && at + 2 < bytes.length) {
    if (bytes[at + 1] === 0xd8 && bytes[at + 2] === 0xff) return at;
    at = bytes.indexOf(0xff, at + 1);
  }
  return -1;
}

function endsScan(marker: number): boolean {
  if (marker === 0x00 || marker === 0xff) return false;
  return marker < 0xd0 || marker > 0xd7;
}

function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function exited(child: ChildProcess): Promise<{ readonly code: number | null }> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve({ code: child.exitCode });
  return new Promise((resolve) => {
    child.once('exit', (code) => resolve({ code }));
    child.once('error', () => resolve({ code: null }));
  });
}

export function spawned(child: ChildProcess): Promise<boolean> {
  if (child.pid !== undefined) return Promise.resolve(true);
  return new Promise((resolve) => {
    child.once('spawn', () => resolve(true));
    child.once('error', () => resolve(false));
  });
}

export async function terminate(child: ChildProcess): Promise<void> {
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

export async function collect(child: ChildProcess, timeoutMs: number): Promise<string> {
  const chunks: Buffer[] = [];
  const done = closed(child);
  child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
  if (!(await settleWithin(done, timeoutMs))) await terminate(child);
  return Buffer.concat(chunks).toString('utf8');
}

export function closed(child: ChildProcess): Promise<{ readonly code: number | null }> {
  return new Promise((resolve) => {
    child.once('close', (code: number | null) => resolve({ code }));
    child.once('error', () => resolve({ code: null }));
  });
}

export async function settleWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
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

const found = new Map<string, Promise<string | undefined>>();
const passthroughs = new Map<string, Promise<'-fps_mode' | '-vsync'>>();

export const hostTools: FrameTools = {
  find(tool) {
    let lookup = found.get(tool);
    if (lookup === undefined) {
      lookup = locate(tool).catch(() => undefined);
      found.set(tool, lookup);
    }
    return lookup;
  },
  spawn(file, args, stdin) {
    return spawn(file, args, { stdio: [stdin, 'pipe', 'ignore'], windowsHide: true });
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

function passthroughOf(version: string): '-fps_mode' | '-vsync' {
  const release = /version n?(\d+)\.(\d+)/.exec(version);
  if (release === null) return '-fps_mode';
  const [major, minor] = [Number(release[1]), Number(release[2])];
  return major < 5 || (major === 5 && minor < 1) ? '-vsync' : '-fps_mode';
}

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
  const configured = tool === 'ffmpeg' ? process.env['E2E_FFMPEG_PATH'] : undefined;
  if (configured !== undefined && configured !== '') return configured;
  return onPath(process.platform === 'win32' ? `${tool}.exe` : tool);
}

function onPath(name: string): string | undefined {
  for (const directory of (process.env['PATH'] ?? '').split(path.delimiter)) {
    if (directory === '') continue;
    const candidate = path.join(directory, name);
    if (executable(candidate)) return candidate;
  }
  return undefined;
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
