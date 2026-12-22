import { EngineError, type EngineCall } from './contract.ts';
import type { EngineVideoChunk, EngineVideoConfig, EngineVideoStreamOptions } from './index.ts';
import { sameVideoConfig } from './h264.ts';
import { createLiveCapture, highestBound, wider, type LiveCapture } from './live-capture.ts';
import type { LiveVideoConfig, VideoSubscriber } from './surface.ts';

export const VIDEO_QUEUE_CHUNKS = 60;

export const VIDEO_QUEUE_BYTES = 8 * 1024 * 1024;

export const VIDEO_DEFAULT_FPS = 15;

export const VIDEO_DEFAULT_BITRATE = 1_500_000;

export const VIDEO_DEFAULT_KEYFRAME_MS = 2_000;

export interface VideoCaptureParts {
  readonly supported: () => boolean;
  readonly start: (options: EngineVideoStreamOptions, call: EngineCall) => Promise<void>;
  readonly stop: (call: EngineCall) => Promise<void>;
  readonly restartOnClear: () => boolean;
}

export type VideoCapture = LiveCapture<VideoSubscriber>;

interface Bounds {
  readonly maxFps?: number | undefined;
  readonly maxLongSide?: number | undefined;
  readonly bitrate?: number | undefined;
  readonly keyframeIntervalMs?: number | undefined;
}

export function createVideoCapture(parts: VideoCaptureParts): VideoCapture {
  let config: LiveVideoConfig | undefined;
  let gop: EngineVideoChunk[] | undefined;
  let gopBytes = 0;
  let overflowed = false;

  const accept = (chunk: EngineVideoChunk): 'deliver' | 'drop' | { readonly failure: unknown } => {
    if (!isChunk(chunk)) return { failure: new EngineError('ENGINE_FAILURE', 'the engine pushed a malformed live video chunk', { retryable: false }) };
    if (chunk.config !== undefined) {
      if (chunk.type !== 'key') return { failure: new EngineError('ENGINE_FAILURE', 'the engine pushed a live video config on a delta chunk', { retryable: false }) };
      const next = liveConfig(chunk.config);
      if (config === undefined || !sameVideoConfig(config, next)) config = next;
    }
    if (config === undefined) {
      if (chunk.type === 'delta') return 'drop';
      return { failure: new EngineError('ENGINE_FAILURE', 'the engine pushed its first live video keyframe without a config', { retryable: false }) };
    }
    if (chunk.type === 'key') {
      gop = [chunk];
      gopBytes = chunk.data.byteLength;
      overflowed = false;
    } else if (gop !== undefined) {
      gop.push(chunk);
      gopBytes += chunk.data.byteLength;
      if (gop.length > VIDEO_QUEUE_CHUNKS || gopBytes > VIDEO_QUEUE_BYTES) {
        gop = undefined;
        gopBytes = 0;
        overflowed = true;
      }
    }
    return 'deliver';
  };

  const forget = (): void => {
    gop = undefined;
    gopBytes = 0;
    overflowed = false;
  };

  const replay = (subscriber: VideoSubscriber): boolean => {
    if (config === undefined || gop === undefined) return !overflowed;
    const current = config;
    for (const chunk of gop) subscriber.chunk(chunk, current);
    return true;
  };

  return createLiveCapture<EngineVideoChunk, Bounds, VideoSubscriber>({
    stopping: 'stopping live video',
    supported: parts.supported,
    restartOnClear: parts.restartOnClear,
    start: (bounds, sink, call) =>
      parts.start({ onChunk: (chunk) => sink.push(chunk), onClear: () => sink.clear(), onError: (cause) => sink.fail(cause), codec: 'h264', ...bounds }, call),
    async stop(call) {
      config = undefined;
      forget();
      await parts.stop(call);
    },
    bounds: (subscribers) => ({
      maxFps: highestWithDefault(subscribers, (subscriber) => subscriber.maxFps, VIDEO_DEFAULT_FPS),
      maxLongSide: highestBound(subscribers, (subscriber) => subscriber.maxLongSide),
      bitrate: highestWithDefault(subscribers, (subscriber) => subscriber.bitrate, VIDEO_DEFAULT_BITRATE),
      keyframeIntervalMs: lowestWithDefault(subscribers, (subscriber) => subscriber.keyframeIntervalMs, VIDEO_DEFAULT_KEYFRAME_MS),
    }),
    widens: (active, wanted) =>
      (wanted.maxFps ?? VIDEO_DEFAULT_FPS) > (active.maxFps ?? VIDEO_DEFAULT_FPS) ||
      wider(active.maxLongSide, wanted.maxLongSide) ||
      (wanted.bitrate ?? VIDEO_DEFAULT_BITRATE) > (active.bitrate ?? VIDEO_DEFAULT_BITRATE) ||
      (wanted.keyframeIntervalMs ?? VIDEO_DEFAULT_KEYFRAME_MS) < (active.keyframeIntervalMs ?? VIDEO_DEFAULT_KEYFRAME_MS),
    feed: {
      accept,
      deliver(subscriber, chunk) {
        if (config !== undefined) subscriber.chunk(chunk, config);
      },
      replay,
      forget,
    },
  });
}

function highestWithDefault(subscribers: ReadonlySet<VideoSubscriber>, read: (subscriber: VideoSubscriber) => number | undefined, fallback: number): number | undefined {
  const most = extreme(subscribers, read, Math.max);
  if (most === undefined) return undefined;
  const defaulted = [...subscribers].some((subscriber) => read(subscriber) === undefined);
  return defaulted && most <= fallback ? undefined : most;
}

function lowestWithDefault(subscribers: ReadonlySet<VideoSubscriber>, read: (subscriber: VideoSubscriber) => number | undefined, fallback: number): number | undefined {
  const least = extreme(subscribers, read, Math.min);
  if (least === undefined) return undefined;
  const defaulted = [...subscribers].some((subscriber) => read(subscriber) === undefined);
  return defaulted && least >= fallback ? undefined : least;
}

function extreme<Subscriber>(subscribers: ReadonlySet<Subscriber>, read: (subscriber: Subscriber) => number | undefined, pick: (one: number, other: number) => number): number | undefined {
  let chosen: number | undefined;
  for (const subscriber of subscribers) {
    const value = read(subscriber);
    if (value !== undefined) chosen = chosen === undefined ? value : pick(chosen, value);
  }
  return chosen;
}

function liveConfig(config: EngineVideoConfig): LiveVideoConfig {
  return { codec: config.codec, description: config.description, width: config.width, height: config.height, scale: config.scale ?? 1 };
}

function isChunk(value: unknown): value is EngineVideoChunk {
  if (typeof value !== 'object' || value === null) return false;
  const { type, data, timestamp, config } = value as Partial<Record<keyof EngineVideoChunk, unknown>>;
  return (type === 'key' || type === 'delta') && data instanceof Uint8Array && data.byteLength > 0 && typeof timestamp === 'number' && Number.isFinite(timestamp) && (config === undefined || isConfig(config));
}

function isConfig(value: unknown): value is EngineVideoConfig {
  if (typeof value !== 'object' || value === null) return false;
  const { codec, description, width, height, scale } = value as Partial<Record<keyof EngineVideoConfig, unknown>>;
  const positive = (number: unknown): boolean => typeof number === 'number' && Number.isFinite(number) && number > 0;
  return typeof codec === 'string' && codec !== '' && description instanceof Uint8Array && description.byteLength > 0 && positive(width) && positive(height) && (scale === undefined || positive(scale));
}
