
import { EngineError, type EngineCall, type EngineFramesOptions } from '@e2e-dev/core/engine';
import { call, translate, type DesktopDriver, type Envelope } from './driver.ts';
import type { StreamFailure, StreamFrame } from './native.ts';

const FOLLOW_MS = 500;

const RETRY_MS = 2_000;

const TRANSIENT_RETRY_MS = 100;

const MAX_TRANSIENT_RETRIES = 3;

const BACKGROUND_MS = 10_000;

const LATE_STOP_MS = 5_000;

export interface StreamWindow {
  readonly id: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

interface FrameStreamHost {
  readonly driver: () => DesktopDriver | undefined;
  readonly window: (call: Pick<EngineCall, 'signal' | 'timeoutMs'>) => Promise<StreamWindow | undefined>;
}

interface Source {
  readonly window: StreamWindow;
  readonly started: Promise<Envelope<{ readonly stream_id: number }>>;
  stopping?: Promise<Envelope<unknown>> | undefined;
  stopped: boolean;
}

export class FrameStream {
  private source: Source | undefined;
  private stopped = false;
  private following = false;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private rerun = false;
  private selection = 0;
  private lost: { readonly windowId: string; readonly error: string } | undefined;
  private transientRetries = 0;
  private failed = false;
  private readonly lifetime = new AbortController();
  private readonly closing = new Set<Promise<void>>();

  constructor(
    private readonly host: FrameStreamHost,
    private readonly options: EngineFramesOptions,
  ) {}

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

  refresh(targetId?: string): void {
    if (this.stopped) return;
    if (targetId !== undefined) {
      this.selection += 1;
      if (this.source !== undefined && this.source.window.id !== targetId) {
        this.source.stopped = true;
      }
    }
    if (this.running !== undefined) {
      this.rerun = true;
      return;
    }
    if (this.following) this.schedule(0);
  }

  async stop(operation: Pick<EngineCall, 'signal' | 'timeoutMs'>): Promise<void> {
    this.stopped = true;
    this.following = false;
    clearTimeout(this.timer);
    this.lifetime.abort();
    if (this.source !== undefined) this.source.stopped = true;
    const deadline = Date.now() + operation.timeoutMs;
    await within(Promise.all([this.running, ...this.closing]), operation.timeoutMs);
    const current = this.source;
    if (current !== undefined) {
      await this.close(current, { signal: operation.signal, timeoutMs: Math.max(1, deadline - Date.now()) });
      if (this.source === current) this.source = undefined;
    }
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
    if (this.stopped || this.failed) return;
    this.timer = setTimeout(() => this.tick(), delayMs);
    this.timer.unref();
  }

  private tick(): void {
    this.timer = undefined;
    if (this.stopped || this.running !== undefined) return;
    this.running = this.follow().then(
      () => FOLLOW_MS,
      (cause: unknown) => {
        if (this.lost !== undefined) {
          if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE' && this.transientRetries < MAX_TRANSIENT_RETRIES) {
            this.transientRetries += 1;
            return TRANSIENT_RETRY_MS;
          }
          this.fail(this.lost.error, cause);
        }
        return RETRY_MS;
      },
    ).then((delay) => {
      this.running = undefined;
      const next = this.rerun ? 0 : delay;
      this.rerun = false;
      this.schedule(next);
    });
  }

  private async follow(): Promise<void> {
    const operation: EngineCall = { signal: this.lifetime.signal, timeoutMs: BACKGROUND_MS, origin: 'test' };
    const selection = this.selection;
    const window = await this.host.window(operation);
    let cleared = false;
    if (this.lost !== undefined && this.lost.windowId !== window?.id) {
      this.lost = undefined;
      this.transientRetries = 0;
      this.options.onClear?.();
      cleared = true;
    }
    if (this.stopped || (this.source?.stopped !== true && sameWindow(this.source?.window, window))) return;
    const previous = this.source;
    this.source = undefined;
    if (!cleared && previous !== undefined && previous.window.id !== window?.id) {
      this.options.onClear?.();
    }
    if (previous !== undefined) await this.close(previous, operation);
    if (window !== undefined && !this.stopped && this.selection === selection) await this.open(window, operation);
  }

  private async open(window: StreamWindow, operation: EngineCall): Promise<void> {
    const driver = this.requireDriver();
    let source: Source | undefined;
    const onFrame = (frame: StreamFrame | StreamFailure | null): void => {
      if (frame === null || source === undefined || source.stopped || this.stopped) return;
      if ('error' in frame) {
        this.ended(source, frame.error);
        return;
      }
      this.lost = undefined;
      this.transientRetries = 0;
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
      if (this.source === source) this.source = undefined;
      this.release(source);
      throw translate(cause, 'start frames', false);
    }
  }

  private ended(source: Source, error: string): void {
    source.stopped = true;
    if (this.lost !== undefined && this.lost.windowId === source.window.id) {
      this.fail(error);
      return;
    }
    this.lost = { windowId: source.window.id, error };
    this.transientRetries = 0;
    this.refresh();
  }

  private fail(error: string, restart?: unknown): void {
    this.lost = undefined;
    this.transientRetries = 0;
    if (this.stopped) return;
    this.failed = true;
    clearTimeout(this.timer);
    const source = this.source;
    this.source = undefined;
    if (source !== undefined) this.release(source);
    const cause = restart === undefined ? undefined : translate(restart, 'restart frames', false);
    const message = cause === undefined ? `live frames stopped: ${error}` : `live frames stopped: ${error}; restarting them failed: ${cause.message}`;
    this.options.onError?.(new EngineError('ENGINE_FAILURE', message, { retryable: false, ...(cause === undefined ? {} : { cause }) }));
  }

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
      this.release(source);
      throw translate(cause, 'stop frames', false);
    }
  }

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

  private stopNative(source: Source, driver: DesktopDriver, timeoutMs: number): Promise<Envelope<unknown>> {
    if (source.stopping === undefined) {
      const wrapped = source.started
        .then((started) => {
          if (!started.ok) return { ok: true, data: undefined } as const;
          return driver.stopFrameStream(started.data.stream_id, timeoutMs);
        })
        .then(
          (result) => {
            if (!result.ok && source.stopping === wrapped) source.stopping = undefined;
            return result;
          },
          (cause: unknown) => {
            if (source.stopping === wrapped) source.stopping = undefined;
            throw cause;
          },
        );
      source.stopping = wrapped;
    }
    return source.stopping;
  }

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

async function within(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work.catch(() => undefined), new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  clearTimeout(timer);
}

function sameWindow(streamed: StreamWindow | undefined, now: StreamWindow | undefined): boolean {
  if (streamed === undefined || now === undefined) return streamed === now;
  return streamed.id === now.id && Math.round(streamed.width ?? 0) === Math.round(now.width ?? 0) && Math.round(streamed.height ?? 0) === Math.round(now.height ?? 0);
}
