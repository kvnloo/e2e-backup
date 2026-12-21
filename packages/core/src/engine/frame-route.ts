import type { EngineCall } from './contract.ts';
import type { EngineFrame, EngineFramesOptions } from './index.ts';
import { createLiveCapture, highestBound, wider, type LiveCapture } from './live-capture.ts';
import type { FrameSubscriber } from './surface.ts';

export interface FrameCaptureParts {
  readonly supported: () => boolean;
  readonly start: (options: EngineFramesOptions, call: EngineCall) => Promise<void>;
  readonly stop: (call: EngineCall) => Promise<void>;
}

export type FrameCapture = LiveCapture<FrameSubscriber>;

interface Bounds {
  readonly maxFps?: number | undefined;
  readonly maxLongSide?: number | undefined;
}

export function createFrameCapture(parts: FrameCaptureParts): FrameCapture {
  let latest: EngineFrame | undefined;
  return createLiveCapture<EngineFrame, Bounds, FrameSubscriber>({
    stopping: 'stopping live frames',
    supported: parts.supported,
    start: (bounds, sink, call) => parts.start({ onFrame: (frame) => sink.push(frame), onClear: () => sink.clear(), onError: (cause) => sink.fail(cause), ...bounds }, call),
    stop: parts.stop,
    bounds: (subscribers) => ({
      maxFps: highestBound(subscribers, (subscriber) => subscriber.maxFps),
      maxLongSide: highestBound(subscribers, (subscriber) => subscriber.maxLongSide),
    }),
    widens: (active, wanted) => wider(active.maxFps, wanted.maxFps) || wider(active.maxLongSide, wanted.maxLongSide),
    feed: {
      accept(frame) {
        if (!isFrame(frame)) return 'drop';
        latest = frame;
        return 'deliver';
      },
      deliver: (subscriber, frame) => subscriber.frame(frame),
      replay(subscriber) {
        if (latest !== undefined) subscriber.frame(latest);
        return true;
      },
      forget() {
        latest = undefined;
      },
    },
  });
}

function isFrame(value: unknown): value is EngineFrame {
  if (typeof value !== 'object' || value === null) return false;
  const { data, mediaType, width, height, scale, timestamp } = value as Partial<Record<keyof EngineFrame, unknown>>;
  const positive = (number: unknown): boolean => typeof number === 'number' && Number.isFinite(number) && number > 0;
  return (
    data instanceof Uint8Array &&
    data.byteLength > 0 &&
    mediaType === 'image/jpeg' &&
    positive(width) &&
    positive(height) &&
    (scale === undefined || positive(scale)) &&
    typeof timestamp === 'number' &&
    Number.isFinite(timestamp)
  );
}
