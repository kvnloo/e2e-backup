/**
 * Live frames of the app's active window, for `startFrames`: the native
 * driver streams one window (ScreenCaptureKit on macOS, the window drawing
 * itself on Windows) and pushes each JPEG here, newest first, never waiting
 * on JavaScript. The window is looked up again every `FOLLOW_MS`, so the
 * stream follows a window the app or the test brings forward, one that
 * resizes, and the app quitting and opening again. Nothing here reads or
 * changes node refs or the screen list: it only lists windows.
 */

import { EngineError, type EngineCall, type EngineFramesOptions } from '@e2e-dev/core/engine';
import { call, translate, type DesktopDriver, type Envelope } from './driver.ts';
import type { StreamFrame } from './native.ts';

/** How often the window to stream is looked up again. */
const FOLLOW_MS = 500;

/** How long the stream waits after a window it could not stream before it tries again. */
const RETRY_MS = 2_000;

/** How long starting or stopping a stream may take when no call bounds it: one the stream makes on its own as it follows the window. */
const BACKGROUND_MS = 10_000;

/** How long a stream whose start answered after its caller gave up gets to stop. */
const LATE_STOP_MS = 5_000;

/** The window to stream, and its size, which a stream is sized to when it starts. */
export interface StreamWindow {
  readonly id: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

/** What a frame stream reads from the surface. */
interface FrameStreamHost {
  /** The loaded driver, or undefined once the runtime was disposed. */
  readonly driver: () => DesktopDriver | undefined;
  /** The window a call that names no screen reads now; undefined while the app runs no window. Changes nothing. */
  readonly window: (call: Pick<EngineCall, 'signal' | 'timeoutMs'>) => Promise<StreamWindow | undefined>;
}

/** One native stream of one window. */
interface Source {
  readonly window: StreamWindow;
  /** The native start, as the driver answers it, kept to stop a stream that started after its caller gave up. */
  readonly started: Promise<Envelope<{ readonly stream_id: number }>>;
  /** Shared native stop call so retries and background cleanup await the same completion. */
  stopping?: Promise<Envelope<unknown>> | undefined;
  /** Set once the source is stopped: a frame it pushes after that is dropped. */
  stopped: boolean;
}

export class FrameStream {
  private source: Source | undefined;
  private stopped = false;
  /** Set once `start` succeeded: only then does a refresh look for the window again. */
  private following = false;
  private timer: NodeJS.Timeout | undefined;
  /** The start or lookup running now. Only one runs at a time; a stop waits for it. */
  private running: Promise<void> | undefined;
  /** A refresh came while a lookup ran: the next one runs as soon as it ends. */
  private rerun = false;
  /** Aborted by `stop`, so a lookup or start the stream made on its own gives up at once. */
  private readonly lifetime = new AbortController();
  /** Stops of streams whose start or stop did not answer in time; a stop waits for them. */
  private readonly closing = new Set<Promise<void>>();

  constructor(
    private readonly host: FrameStreamHost,
    private readonly options: EngineFramesOptions,
  ) {}

  /**
   * Streams the active window, and resolves once its stream runs, or at once while the app shows no window: frames
   * then start when one opens. A stream that cannot start fails it, and never follows the window after.
   */
  async start(operation: EngineCall): Promise<void> {
    const bounded = this.bounded(operation);
    const work = (async () => {
      const window = await this.host.window(bounded).catch((cause: unknown) => Promise.reject(translate(cause, 'start frames', false)));
      if (window !== undefined && !this.stopped) await this.open(window, bounded);
    })();
    this.running = work.catch(() => undefined);
    try {
      await work;
    } finally {
      this.running = undefined;
    }
    this.following = true;
    const delay = this.rerun ? 0 : FOLLOW_MS;
    this.rerun = false;
    this.schedule(delay);
  }

  /** Looks for the window to stream again now, as after the app opened or quit. */
  refresh(): void {
    if (this.stopped) return;
    if (this.running !== undefined) {
      this.rerun = true;
      return;
    }
    if (this.following) this.schedule(0);
  }

  /** Stops the stream: no frame reaches `onFrame` once it resolves. A stream that never started stops at once. */
  async stop(operation: Pick<EngineCall, 'signal' | 'timeoutMs'>): Promise<void> {
    this.stopped = true;
    this.following = false;
    clearTimeout(this.timer);
    this.lifetime.abort();
    if (this.source !== undefined) this.source.stopped = true;
    const deadline = Date.now() + operation.timeoutMs;
    // The lookup running now gives up at once, but may have started or queued a stream stop first: wait for it, then
    // stop whichever stream is current and drain any cleanup registered during cancellation.
    await within(Promise.all([this.running, ...this.closing]), operation.timeoutMs);
    const current = this.source;
    this.source = undefined;
    if (current !== undefined) await this.close(current, { signal: operation.signal, timeoutMs: Math.max(1, deadline - Date.now()) });
    while (this.closing.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new EngineError('OPERATION_TIMEOUT', 'stopping live frames timed out', { retryable: false });
      }
      await within(Promise.all(this.closing), remaining);
    }
  }

  private schedule(delayMs: number): void {
    clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = setTimeout(() => this.tick(), delayMs);
    this.timer.unref();
  }

  /** Runs one lookup, then schedules the next: sooner when a refresh came meanwhile, later after one that failed. */
  private tick(): void {
    this.timer = undefined;
    if (this.stopped || this.running !== undefined) return;
    this.running = this.follow().then(
      () => FOLLOW_MS,
      () => RETRY_MS,
    ).then((delay) => {
      this.running = undefined;
      const next = this.rerun ? 0 : delay;
      this.rerun = false;
      this.schedule(next);
    });
  }

  /** Streams the window that is active now, if it is not the one streamed, or changed size. */
  private async follow(): Promise<void> {
    const operation: EngineCall = { signal: this.lifetime.signal, timeoutMs: BACKGROUND_MS, origin: 'test' };
    const window = await this.host.window(operation);
    if (this.stopped || sameWindow(this.source?.window, window)) return;
    const previous = this.source;
    this.source = undefined;
    if (previous !== undefined && previous.window.id !== window?.id) this.options.onClear?.();
    if (previous !== undefined) await this.close(previous, operation);
    if (window !== undefined && !this.stopped) await this.open(window, operation);
  }

  /** Starts a native stream of `window`, made current before it answers, so a stop that comes meanwhile stops it. */
  private async open(window: StreamWindow, operation: EngineCall): Promise<void> {
    const driver = this.requireDriver();
    let source: Source | undefined;
    const onFrame = (frame: StreamFrame | null): void => {
      if (frame === null || source === undefined || source.stopped || this.stopped) return;
      const data = new Uint8Array(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
      this.options.onFrame({ data, mediaType: 'image/jpeg', width: frame.width, height: frame.height, scale: frame.scale, timestamp: frame.timestamp });
    };
    const started = driver.startFrameStream(
      { windowId: window.id, timeoutMs: Math.max(1, operation.timeoutMs), ...(this.options.maxFps === undefined ? {} : { maxFps: this.options.maxFps }), ...(this.options.maxLongSide === undefined ? {} : { maxLongSide: this.options.maxLongSide }) },
      onFrame,
    );
    source = { window, started, stopped: false };
    this.source = source;
    try {
      await call(() => started, { label: 'start frames', input: false, signal: operation.signal, timeoutMs: operation.timeoutMs });
    } catch (cause) {
      // The next lookup tries the window again; a start that went on after its call gave up is stopped once it answers.
      if (this.source === source) this.source = undefined;
      this.release(source);
      throw translate(cause, 'start frames', false);
    }
  }

  /** Stops `source`'s native stream once its start answered; a start that failed left none. */
  private async close(source: Source, operation: Pick<EngineCall, 'signal' | 'timeoutMs'>): Promise<void> {
    source.stopped = true;
    const driver = this.host.driver();
    if (driver === undefined) return;
    try {
      await call(() => this.stopNative(source, driver, Math.max(1, operation.timeoutMs)), {
        label: 'stop frames',
        input: false,
        signal: operation.signal,
        timeoutMs: operation.timeoutMs,
      });
    } catch (cause) {
      // The start may still run, or the stop did not answer: stop the stream whenever its start answers.
      this.release(source);
      throw translate(cause, 'stop frames', false);
    }
  }

  /** Stops `source`'s native stream once its start answers, bound to no call: a start that answers late never leaks. */
  private release(source: Source): void {
    source.stopped = true;
    const driver = this.host.driver();
    if (driver === undefined) return;
    const released = this.stopNative(source, driver, LATE_STOP_MS)
      .then(() => undefined)
      .catch(() => undefined);
    this.closing.add(released);
    void released.finally(() => this.closing.delete(released));
  }

  /** Issues at most one native `stopFrameStream` per source so overlapping stops await the same completion. */
  private stopNative(source: Source, driver: DesktopDriver, timeoutMs: number): Promise<Envelope<unknown>> {
    source.stopping ??= source.started.then((started) => {
      if (!started.ok) return { ok: true, data: undefined } as const;
      return driver.stopFrameStream(started.data.stream_id, timeoutMs);
    });
    return source.stopping;
  }

  /** `operation`, also given up once the stream stops; its time left is read when asked, as the caller's is. */
  private bounded(operation: EngineCall): EngineCall {
    const signal = AbortSignal.any([operation.signal, this.lifetime.signal]);
    return {
      signal,
      origin: operation.origin,
      get timeoutMs() {
        return operation.timeoutMs;
      },
    };
  }

  private requireDriver(): DesktopDriver {
    const driver = this.host.driver();
    if (driver === undefined) throw new EngineError('INVALID_STATE', 'the desktop engine is not initialized', { retryable: false });
    return driver;
  }
}

/** Waits for `work` until `timeoutMs` passes; never rejects. */
async function within(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work.catch(() => undefined), new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  clearTimeout(timer);
}

/** Whether two windows are the same one at the same size, so its stream keeps running. */
function sameWindow(streamed: StreamWindow | undefined, now: StreamWindow | undefined): boolean {
  if (streamed === undefined || now === undefined) return streamed === now;
  return streamed.id === now.id && Math.round(streamed.width ?? 0) === Math.round(now.width ?? 0) && Math.round(streamed.height ?? 0) === Math.round(now.height ?? 0);
}
