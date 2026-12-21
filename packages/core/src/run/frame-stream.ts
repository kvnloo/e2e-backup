
import type { EngineFrame } from '../engine/index.ts';
import type { FrameStreamRoute, FrameSubscriber, TargetSession } from '../engine/surface.ts';
import { ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { isAbortSignal, isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { MAX_TIMER_MS } from '../internal/time.ts';
import type { ScreenFrame, ScreenFramesOptions, ScreenStream } from '../types.ts';

const API = 'screen.stream.frames';

export function screenStream(session: Pick<TargetSession, 'frameStream'>, targetName: string, ended: AbortSignal): ScreenStream {
  return {
    frames(given?: ScreenFramesOptions): ReadableStream<ScreenFrame> {
      const options = readOptions(given);
      const route = session.frameStream;
      if (!route.supported) {
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${API}(): target "${targetName}" has an engine that does not support live frame streaming`);
      }
      const { signal } = options;
      if (signal?.aborted === true) return settledStream({ failure: signal.reason });
      if (ended.aborted) return settledStream(undefined);
      return readerStream(route, ended, options);
    },
  };
}

function readOptions(options: unknown): ScreenFramesOptions {
  if (options !== undefined && !isPlainObject(options)) {
    throw new TestError('INVALID_ARGUMENT', `${API}() takes one options object: { maxFps, maxLongSide, signal }`);
  }
  if (options === undefined) return {};
  rejectUnknownOptions(API, options, ['maxFps', 'maxLongSide', 'signal']);
  const { maxFps, maxLongSide, signal } = options;
  if (maxFps !== undefined && (typeof maxFps !== 'number' || !Number.isFinite(maxFps) || maxFps <= 0)) {
    throw new TestError('INVALID_ARGUMENT', `${API}() options.maxFps must be a finite number above 0`);
  }
  if (maxLongSide !== undefined && (typeof maxLongSide !== 'number' || !Number.isSafeInteger(maxLongSide) || maxLongSide <= 0)) {
    throw new TestError('INVALID_ARGUMENT', `${API}() options.maxLongSide must be a whole number of pixels above 0`);
  }
  if (signal !== undefined && !isAbortSignal(signal)) {
    throw new TestError('INVALID_ARGUMENT', `${API}() options.signal must be an AbortSignal`);
  }
  return { maxFps, maxLongSide, signal };
}

function settledStream(ended: { readonly failure: unknown } | undefined): ReadableStream<ScreenFrame> {
  return new ReadableStream<ScreenFrame>(
    {
      start(controller) {
        if (ended === undefined) controller.close();
        else controller.error(ended.failure);
      },
    },
    { highWaterMark: 0 },
  );
}

function readerStream(route: FrameStreamRoute, ended: AbortSignal, { maxFps, maxLongSide, signal }: ScreenFramesOptions): ReadableStream<ScreenFrame> {
  const intervalMs = maxFps === undefined ? 0 : 1000 / maxFps;
  let controller: ReadableStreamDefaultController<ScreenFrame> | undefined;
  let detach: (() => void) | undefined;
  let finished = false;
  let latest: EngineFrame | undefined;
  let pending: (() => void) | undefined;
  let deliveredAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deliver = (): void => {
    if (finished || pending === undefined || latest === undefined) return;
    const waitMs = deliveredAt + intervalMs - performance.now();
    if (waitMs > 0) {
      timer ??= setTimeout(() => {
        timer = undefined;
        deliver();
      }, Math.min(Math.ceil(waitMs), MAX_TIMER_MS));
      timer.unref?.();
      return;
    }
    const frame = latest;
    const resolve = pending;
    latest = undefined;
    pending = undefined;
    deliveredAt = performance.now();
    controller?.enqueue(screenFrame(frame));
    resolve();
  };

  const finish = (end: { readonly failure: unknown } | undefined, cancelled = false): void => {
    if (finished) return;
    finished = true;
    latest = undefined;
    clearTimeout(timer);
    signal?.removeEventListener('abort', aborted);
    ended.removeEventListener('abort', closed);
    detach?.();
    if (!cancelled) {
      if (end === undefined) controller?.close();
      else controller?.error(end.failure);
    }
    const resolve = pending;
    pending = undefined;
    resolve?.();
  };
  const aborted = (): void => finish({ failure: signal?.reason });
  const closed = (): void => finish(undefined);

  const subscriber: FrameSubscriber = {
    maxFps,
    maxLongSide,
    frame(frame) {
      if (finished) return;
      latest = frame;
      deliver();
    },
    clear() {
      latest = undefined;
      clearTimeout(timer);
      timer = undefined;
    },
    end(failed) {
      finish(failed === undefined ? undefined : { failure: translateEngineError(failed.failure) });
    },
  };

  signal?.addEventListener('abort', aborted, { once: true });
  ended.addEventListener('abort', closed, { once: true });
  return new ReadableStream<ScreenFrame>(
    {
      start(started) {
        controller = started;
      },
      pull() {
        if (finished) return undefined;
        const waited = new Promise<void>((resolve) => {
          pending = resolve;
        });
        detach ??= route.attach(subscriber);
        deliver();
        return waited;
      },
      cancel() {
        finish(undefined, true);
      },
    },
    { highWaterMark: 0 },
  );
}

function screenFrame(frame: EngineFrame): ScreenFrame {
  return {
    data: new Uint8Array(frame.data),
    mediaType: frame.mediaType,
    width: frame.width,
    height: frame.height,
    scale: frame.scale ?? 1,
    timestamp: frame.timestamp,
    redaction: 'incomplete',
  };
}
