import type { ChildProcess } from 'node:child_process';
import { createAnnexBParser, EngineError, raceAbort, type EngineVideoStreamOptions } from '@e2e-dev/core/engine';
import { closed, collect, hostTools, killRemote, settleWithin, spawned, terminate, type FrameTools, type LocalDevice } from './frame-stream.ts';

export interface VideoSource {
  local(): LocalDevice | undefined;
  readonly pixelUnits: boolean;
}

const MIN_RECORD_RUN_MS = 5_000;
const QUERY_MS = 5_000;
const STOP_TASKS_MS = 2_000;
const DEFAULT_BITRATE = 1_500_000;
const IDLE_FLUSH_MS = 250;

export class VideoStream {
  private run: VideoRun | undefined;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly source: VideoSource,
    private readonly tools: FrameTools = hostTools,
  ) {}

  async start(options: EngineVideoStreamOptions, signal: AbortSignal): Promise<void> {
    await this.stop();
    if (signal.aborted) throw new EngineError('CANCELLED', 'starting live video cancelled', { retryable: false });
    const run = new VideoRun(options, this.tools);
    this.run = run;
    try {
      await raceAbort(run.begin(this.source), signal, 'starting live video');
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

interface Recording {
  readonly adb: string;
  readonly serial: string;
  readonly command: string;
  readonly logicalLongSide: number;
  readonly pixelUnits: boolean;
}

class VideoRun {
  private readonly controller = new AbortController();
  private readonly children = new Set<ChildProcess>();
  private readonly tasks = new Set<Promise<unknown>>();
  private pid: { readonly adb: string; readonly serial: string; readonly id: string } | undefined;
  private killing: Promise<void> = Promise.resolve();
  private started = false;
  private failure: { readonly cause: unknown } | undefined;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly options: EngineVideoStreamOptions,
    private readonly tools: FrameTools,
  ) {}

  private get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  async begin(source: VideoSource): Promise<void> {
    const local = source.local();
    if (local === undefined) throw new EngineError('UNSUPPORTED_CAPABILITY', 'native live video needs a local Android device', { retryable: false });
    const adb = await this.tools.find('adb');
    if (this.stopped) return;
    if (adb === undefined) {
      throw new EngineError('ENGINE_FAILURE', 'live video needs adb: install the Android SDK platform-tools and set ANDROID_HOME or put adb on PATH', { retryable: false });
    }
    const display = await this.display(adb, local.id);
    if (display === undefined) return;
    await this.record(recording(adb, local.id, display, this.options, source.pixelUnits));
    if (this.failure !== undefined) throw this.failure.cause;
    this.started = true;
  }

  stop(): Promise<void> {
    this.stopping ??= (async () => {
      this.controller.abort();
      await Promise.all([...this.children].map((child) => terminate(child)));
      await settleWithin(Promise.allSettled(this.tasks), STOP_TASKS_MS);
      void this.killRemote();
      let seen: Promise<void>;
      do {
        seen = this.killing;
        await seen;
      } while (seen !== this.killing);
    })();
    return this.stopping;
  }

  private fail(cause: unknown): void {
    if (this.failure !== undefined || this.stopped) return;
    this.failure = { cause };
    if (this.started) this.options.onError?.(cause);
  }

  private spawn(file: string, args: readonly string[]): ChildProcess {
    const child = this.tools.spawn(file, args, 'ignore');
    child.on('error', () => this.children.delete(child));
    this.children.add(child);
    child.once('exit', () => this.children.delete(child));
    if (this.stopped) void terminate(child);
    return child;
  }

  private task(work: Promise<unknown>): void {
    const pending = work.catch(() => undefined);
    this.tasks.add(pending);
    void pending.finally(() => this.tasks.delete(pending));
  }

  private setPid(adb: string, serial: string, id: string | undefined): void {
    this.pid = id === undefined ? undefined : { adb, serial, id };
    if (this.stopped) void this.killRemote();
  }

  private killRemote(): Promise<void> {
    const pid = this.pid;
    this.pid = undefined;
    if (pid !== undefined) {
      const kill = killRemote(this.tools, pid, pid.id).catch(() => undefined);
      this.killing = Promise.all([this.killing, kill]).then(() => undefined);
    }
    return this.killing;
  }

  private async display(adb: string, serial: string): Promise<Display | undefined> {
    const child = this.spawn(adb, ['-s', serial, 'shell', 'wm size; wm density; dumpsys display | grep -m1 mOverrideDisplayInfo']);
    const output = await collect(child, QUERY_MS);
    if (this.stopped) return undefined;
    const size = /Override size:\s*(\d+)x(\d+)/.exec(output) ?? /Physical size:\s*(\d+)x(\d+)/.exec(output);
    const density = /Override density:\s*(\d+)/.exec(output) ?? /Physical density:\s*(\d+)/.exec(output);
    if (size === null || density === null || !(Number(density[1]) > 0)) {
      throw new EngineError('ENGINE_FAILURE', `could not read the display size of Android device ${serial} for live video`, { retryable: false });
    }
    const natural = { width: Number(size[1]), height: Number(size[2]) };
    const current = /real (\d+) x (\d+)/.exec(output);
    const rotated = current !== null && Number(current[1]) === natural.height && Number(current[2]) === natural.width;
    return { width: rotated ? natural.height : natural.width, height: rotated ? natural.width : natural.height, density: Number(density[1]) };
  }

  private async restart(target: Recording, cleared: boolean): Promise<void> {
    const display = await this.display(target.adb, target.serial);
    if (display === undefined) return;
    const next = recording(target.adb, target.serial, display, this.options, target.pixelUnits);
    if (!cleared && (next.command !== target.command || next.logicalLongSide !== target.logicalLongSide)) this.options.onClear?.();
    await this.record(next);
  }

  private async record(target: Recording): Promise<void> {
    if (this.stopped) return;
    const startedAt = Date.now();
    const child = this.spawn(target.adb, ['-s', target.serial, 'exec-out', target.command]);
    let pushed = 0;
    let broken = false;
    let flushedIdle = false;
    let probe = Buffer.alloc(0);
    let truncated = false;
    const parser = createAnnexBParser({
      onChunk: (chunk) => {
        if (this.stopped || this.failure !== undefined) return;
        pushed += 1;
        const { config } = chunk;
        this.options.onChunk(config === undefined ? chunk : { ...chunk, config: { ...config, scale: Math.max(config.width, config.height) / target.logicalLongSide } });
      },
    });
    let idle: ReturnType<typeof setTimeout> | undefined;
    const guarded = (work: () => void): void => {
      if (broken) return;
      try {
        work();
      } catch (cause) {
        broken = true;
        this.fail(cause);
        void terminate(child);
      }
    };
    let announce = (): void => undefined;
    let refuse = (_cause: unknown): void => undefined;
    const ready = new Promise<void>((resolve, reject) => {
      announce = resolve;
      refuse = reject;
    });
    void ready.catch(() => undefined);
    let header: Buffer | undefined = Buffer.alloc(0);
    const feed = (bytes: Buffer): void => {
      if (truncated) return;
      clearTimeout(idle);
      if (flushedIdle) {
        probe = Buffer.concat([probe, bytes]);
        const opens = opensNal(probe);
        if (opens === false) {
          truncated = true;
          this.options.onClear?.();
          void terminate(child);
          return;
        }
        if (opens === true) {
          flushedIdle = false;
          probe = Buffer.alloc(0);
        }
      }
      guarded(() => parser.push(bytes, Date.now()));
      idle = setTimeout(() => {
        idle = undefined;
        if (this.stopped) return;
        flushedIdle = true;
        guarded(() => parser.flush());
      }, IDLE_FLUSH_MS);
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (header === undefined) {
        feed(chunk);
        return;
      }
      header = Buffer.concat([header, chunk]);
      const newline = header.indexOf(0x0a);
      if (newline < 0) return;
      const line = header.subarray(0, newline).toString('latin1').trim();
      const rest = header.subarray(newline + 1);
      header = undefined;
      this.setPid(target.adb, target.serial, /^\d+$/.test(line) ? line : undefined);
      announce();
      if (rest.length > 0) feed(rest);
    });
    this.task(
      closed(child).then(({ code }) => {
        clearTimeout(idle);
        if (!truncated) guarded(() => parser.flush());
        void this.killRemote();
        if (header !== undefined) {
          refuse(new EngineError('ENGINE_FAILURE', `adb exec-out screenrecord on ${target.serial} exited before it started`, { retryable: false }));
          return;
        }
        if (this.stopped || this.failure !== undefined) return;
        if (truncated || (code === 0 && pushed > 0 && Date.now() - startedAt >= MIN_RECORD_RUN_MS)) {
          void this.restart(target, truncated).catch((cause: unknown) => this.fail(cause));
          return;
        }
        this.fail(new EngineError('ENGINE_FAILURE', `screenrecord on ${target.serial} ended (exit ${String(code)}) after ${String(pushed)} video chunks`, { retryable: false }));
      }),
    );
    if (!(await spawned(child))) throw new EngineError('ENGINE_FAILURE', `adb at ${target.adb} did not start`, { retryable: false });
    await ready;
  }
}

interface Display {
  readonly width: number;
  readonly height: number;
  readonly density: number;
}

function recording(adb: string, serial: string, display: Display, { bitrate, maxLongSide }: EngineVideoStreamOptions, pixelUnits: boolean): Recording {
  const long = Math.max(display.width, display.height);
  let size: { readonly width: number; readonly height: number } | undefined;
  if (maxLongSide !== undefined && maxLongSide > 0 && maxLongSide < long) {
    const factor = maxLongSide / long;
    size = { width: even(display.width * factor), height: even(display.height * factor) };
  }
  const logicalLongSide = pixelUnits ? long : long / (display.density / 160);
  const args = ['--output-format=h264', `--bit-rate=${String(Math.max(1, Math.round(bitrate ?? DEFAULT_BITRATE)))}`];
  if (size !== undefined) args.push(`--size=${String(size.width)}x${String(size.height)}`);
  return { adb, serial, command: `echo $$; exec screenrecord ${args.join(' ')} -`, logicalLongSide, pixelUnits };
}

function opensNal(bytes: Uint8Array): boolean | undefined {
  for (let at = 0; at < bytes.length && at < 4; at += 1) {
    if (bytes[at] !== 0) return bytes[at] === 1 && at >= 2;
  }
  return bytes.length >= 4 ? false : undefined;
}

function even(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}
