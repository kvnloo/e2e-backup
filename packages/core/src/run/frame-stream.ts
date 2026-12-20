/**
 * `screen.stream`: live frames of the active screen, one Web `ReadableStream`
 * per reader over the session's one capture (`FrameStreamRoute`). A reader
 * holds only the newest frame it has not read, outside the stream's queue,
 * and gets it when it pulls: a slow reader skips frames instead of reading a
 * stale backlog. A stream attaches on its first read, so one never read
 * starts no capture, and every stream closes when the attempt ends.
 */

import type { EngineFrame } from '../engine/index.ts';
import type { FrameStreamRoute, FrameSubscriber, TargetSession } from '../engine/surface.ts';
import { ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { isAbortSignal, isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { MAX_TIMER_MS } from '../internal/time.ts';
import type { ScreenFrame, ScreenFramesOptions, ScreenStream } from '../types.ts';

const API = 'screen.stream.frames';

/**
 * `screen.stream` over `session`'s capture on target `targetName`, its streams closed once `ended`
 * aborts. The session is read on each `frames()` call, so a screen that
 * never streams never reads it.
 */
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

/** `frames()`'s options, checked: a plain object of known keys and valid values. */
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

/** A stream that has ended before its first read: errored with `ended.failure`, or closed. */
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

/** One reader's stream over `route`, paced to `maxFps`, ended by `signal` or the attempt. */
function readerStream(route: FrameStreamRoute, ended: AbortSignal, { maxFps, maxLongSide, signal }: ScreenFramesOptions): ReadableStream<ScreenFrame> {
  const intervalMs = maxFps === undefined ? 0 : 1000 / maxFps;
  let controller: ReadableStreamDefaultController<ScreenFrame> | undefined;
  let detach: (() => void) | undefined;
  let finished = false;
  /** The newest frame this reader has not read; a newer one replaces it. */
  let latest: EngineFrame | undefined;
  /** Resolves the pull waiting for a frame. */
  let pending: (() => void) | undefined;
  let deliveredAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Hands the newest frame to a waiting pull once the pace allows it, else waits for the pace. */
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

  /** Ends this reader once: detaches it, then closes or errors the stream unless the reader cancelled it. */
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
      // Returns at once: the capture stops in the background once no reader holds it.
      cancel() {
        finish(undefined, true);
      },
    },
    { highWaterMark: 0 },
  );
}

/** A frame as a reader gets it, its bytes the reader's own copy: readers share the engine's frame. */
function screenFrame(frame: EngineFrame): ScreenFrame {
  return {
    // Copy into a plain Uint8Array: Node's Buffer.prototype.slice() returns a shared view.
    data: new Uint8Array(frame.data),
    mediaType: frame.mediaType,
    width: frame.width,
    height: frame.height,
    scale: frame.scale ?? 1,
    timestamp: frame.timestamp,
    redaction: 'incomplete',
  };
}
