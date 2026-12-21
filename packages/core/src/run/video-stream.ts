import type { EngineVideoChunk } from '../engine/index.ts';
import type { LiveVideoConfig, VideoStreamRoute, VideoSubscriber } from '../engine/surface.ts';
import { VIDEO_QUEUE_BYTES, VIDEO_QUEUE_CHUNKS } from '../engine/video-route.ts';
import { ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { isAbortSignal, isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import type { ScreenVideoChunk, ScreenVideoOptions } from '../types.ts';

const API = 'screen.stream.video';

export function videoStream(route: VideoStreamRoute, targetName: string, ended: AbortSignal, given: ScreenVideoOptions): ReadableStream<ScreenVideoChunk> {
  const options = readOptions(given);
  if (!route.supported) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${API}(): target "${targetName}" has an engine that streams neither live video nor live frames`);
  }
  const { signal } = options;
  if (signal?.aborted === true) return settledStream({ failure: signal.reason });
  if (ended.aborted) return settledStream(undefined);
  return readerStream(route, ended, options);
}

export function settledStream<T>(ended: { readonly failure: unknown } | undefined): ReadableStream<T> {
  return new ReadableStream<T>(
    {
      start(controller) {
        if (ended === undefined) controller.close();
        else controller.error(ended.failure);
      },
    },
    { highWaterMark: 0 },
  );
}

function readOptions(options: unknown): ScreenVideoOptions {
  if (!isPlainObject(options)) {
    throw new TestError('INVALID_ARGUMENT', `${API}() takes one options object: { codec: 'h264', maxFps, maxLongSide, bitrate, keyframeIntervalMs, signal }`);
  }
  rejectUnknownOptions(API, options, ['codec', 'maxFps', 'maxLongSide', 'bitrate', 'keyframeIntervalMs', 'signal']);
  const { codec, maxFps, maxLongSide, bitrate, keyframeIntervalMs, signal } = options;
  if (codec !== 'h264') throw new TestError('INVALID_ARGUMENT', `${API}() options.codec must be 'h264'`);
  if (maxFps !== undefined && (typeof maxFps !== 'number' || !Number.isFinite(maxFps) || maxFps <= 0)) {
    throw new TestError('INVALID_ARGUMENT', `${API}() options.maxFps must be a finite number above 0`);
  }
  const whole = (value: unknown, name: string, unit: string): number | undefined => {
    if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)) {
      throw new TestError('INVALID_ARGUMENT', `${API}() options.${name} must be a whole number of ${unit} above 0`);
    }
    return value;
  };
  if (signal !== undefined && !isAbortSignal(signal)) {
    throw new TestError('INVALID_ARGUMENT', `${API}() options.signal must be an AbortSignal`);
  }
  return {
    codec,
    maxFps,
    maxLongSide: whole(maxLongSide, 'maxLongSide', 'pixels'),
    bitrate: whole(bitrate, 'bitrate', 'bits per second'),
    keyframeIntervalMs: whole(keyframeIntervalMs, 'keyframeIntervalMs', 'milliseconds'),
    signal,
  };
}

interface Queued {
  readonly chunk: EngineVideoChunk;
  readonly config: LiveVideoConfig;
}

function readerStream(route: VideoStreamRoute, ended: AbortSignal, { maxFps, maxLongSide, bitrate, keyframeIntervalMs, signal }: ScreenVideoOptions): ReadableStream<ScreenVideoChunk> {
  let controller: ReadableStreamDefaultController<ScreenVideoChunk> | undefined;
  let detach: (() => void) | undefined;
  let finished = false;
  let queue: Queued[] = [];
  let bytes = 0;
  let needKey = true;
  let starved = false;
  let delivered: LiveVideoConfig | undefined;
  let pending: (() => void) | undefined;

  const drop = (): void => {
    queue = [];
    bytes = 0;
  };

  const deliver = (): void => {
    if (finished || pending === undefined) return;
    const next = queue.shift();
    if (next === undefined) return;
    bytes -= next.chunk.data.byteLength;
    const resolve = pending;
    pending = undefined;
    const announce = next.chunk.type === 'key' && next.config !== delivered;
    if (announce) delivered = next.config;
    controller?.enqueue(screenChunk(next.chunk, announce ? next.config : undefined));
    resolve();
  };

  const finish = (end: { readonly failure: unknown } | undefined, cancelled = false): void => {
    if (finished) return;
    finished = true;
    drop();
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

  const subscriber: VideoSubscriber = {
    maxFps,
    maxLongSide,
    bitrate,
    keyframeIntervalMs,
    chunk(chunk, config) {
      if (finished) return;
      if (chunk.type === 'key') {
        drop();
        needKey = false;
        starved = false;
      } else if (needKey) {
        return;
      }
      queue.push({ chunk, config });
      bytes += chunk.data.byteLength;
      if (queue.length > 1 && (queue.length > VIDEO_QUEUE_CHUNKS || bytes > VIDEO_QUEUE_BYTES)) {
        drop();
        needKey = true;
        starved = true;
      }
      deliver();
    },
    clear() {
      drop();
      needKey = true;
      starved = false;
    },
    end(failed) {
      finish(failed === undefined ? undefined : { failure: translateEngineError(failed.failure) });
    },
  };

  signal?.addEventListener('abort', aborted, { once: true });
  ended.addEventListener('abort', closed, { once: true });
  return new ReadableStream<ScreenVideoChunk>(
    {
      start(started) {
        controller = started;
      },
      pull() {
        if (finished) return undefined;
        const waited = new Promise<void>((resolve) => {
          pending = resolve;
        });
        if (detach === undefined) {
          detach = route.attach(subscriber);
        } else if (starved) {
          starved = false;
          route.resync(subscriber);
        }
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

function screenChunk(chunk: EngineVideoChunk, config: LiveVideoConfig | undefined): ScreenVideoChunk {
  const base = { type: chunk.type, data: new Uint8Array(chunk.data), timestamp: chunk.timestamp, redaction: 'incomplete' } as const;
  if (config === undefined) return base;
  return {
    ...base,
    config: { codec: config.codec, description: new Uint8Array(config.description), width: config.width, height: config.height, scale: config.scale },
  };
}
