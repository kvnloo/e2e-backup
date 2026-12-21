
import type { EngineCall } from './contract.ts';
import type { EngineFrame, EngineFramesOptions } from './index.ts';
import { raceAbort } from './timing.ts';
import type { FrameStreamRoute, FrameSubscriber } from './surface.ts';

const FRAME_CALL_MS = 10_000;

const FRAME_STOP_ON_CLOSE_MS = 5_000;

export interface FrameCaptureParts {
  readonly supported: () => boolean;
  readonly start: (options: EngineFramesOptions, call: EngineCall) => Promise<void>;
  readonly stop: (call: EngineCall) => Promise<void>;
}

export interface FrameCapture {
  readonly route: FrameStreamRoute;
  clear(): void;
  shutdown(call: EngineCall): Promise<void>;
}

export function createFrameCapture(parts: FrameCaptureParts): FrameCapture {
  const subscribers = new Set<FrameSubscriber>();
  let closed = false;
  let live = false;
  let running = false;
  let active: Bounds = {};
  let unstopped: { readonly failure: unknown } | undefined;
  let generation = 0;
  let latest: EngineFrame | undefined;
  let queue: Promise<void> = Promise.resolve();
  let queued = 0;
  const lifetime = new AbortController();

  const push = (captured: number, frame: EngineFrame): void => {
    if (captured !== generation || !running || !isFrame(frame)) return;
    latest = frame;
    for (const subscriber of subscribers) tell(() => subscriber.frame(frame));
  };

  const endAll = (ended?: { readonly failure: unknown }): void => {
    for (const subscriber of subscribers) {
      subscribers.delete(subscriber);
      tell(() => subscriber.end(ended));
    }
  };

  const stopCapture = async (call: EngineCall): Promise<void> => {
    running = false;
    latest = undefined;
    generation += 1;
    try {
      await parts.stop(call);
      live = false;
      unstopped = undefined;
    } catch (cause) {
      unstopped = { failure: cause };
    }
  };

  const startCapture = async (bounds: Bounds): Promise<void> => {
    generation += 1;
    const captured = generation;
    live = true;
    running = true;
    active = bounds;
    try {
      await parts.start(
        {
          onFrame: (frame) => push(captured, frame),
          onClear: () => {
            if (captured === generation && running) clear();
          },
          onError: (cause) => fail(captured, cause),
          ...bounds,
        },
        { signal: lifetime.signal, timeoutMs: FRAME_CALL_MS, origin: 'test' },
      );
    } catch (cause) {
      running = false;
      latest = undefined;
      generation += 1;
      endAll({ failure: cause });
      if (!closed) await stopCapture(backgroundCall());
    }
  };

  const fail = (captured: number, cause: unknown): void => {
    if (captured !== generation || !running) return;
    running = false;
    latest = undefined;
    generation += 1;
    endAll({ failure: cause });
    void enqueue(async () => {
      if (live && !closed) await stopCapture(backgroundCall());
    });
  };

  const reconcile = async (): Promise<void> => {
    if (closed) return;
    if (subscribers.size === 0) {
      if (live) await stopCapture(backgroundCall());
      return;
    }
    const wanted = combinedBounds();
    if (running && !widens(active, wanted)) return;
    if (live) {
      await stopCapture(backgroundCall());
      if (live) {
        endAll(unstopped);
        return;
      }
      if (closed || subscribers.size === 0) return;
    }
    await startCapture(combinedBounds());
  };

  const combinedBounds = (): Bounds => ({
    maxFps: highest((subscriber) => subscriber.maxFps),
    maxLongSide: highest((subscriber) => subscriber.maxLongSide),
  });
  const highest = (read: (subscriber: FrameSubscriber) => number | undefined): number | undefined => {
    let most = 0;
    for (const subscriber of subscribers) {
      const value = read(subscriber);
      if (value === undefined) return undefined;
      most = Math.max(most, value);
    }
    return most === 0 ? undefined : most;
  };

  const clear = (): void => {
    latest = undefined;
    for (const subscriber of subscribers) tell(() => subscriber.clear?.());
  };

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    queued += 1;
    queue = queue.then(task).finally(() => {
      queued -= 1;
    });
    return queue;
  };

  const route: FrameStreamRoute = {
    get supported() {
      return parts.supported();
    },
    attach(subscriber) {
      if (closed) {
        tell(() => subscriber.end());
        return () => undefined;
      }
      subscribers.add(subscriber);
      if (running && latest !== undefined) {
        const newest = latest;
        tell(() => subscriber.frame(newest));
      }
      void enqueue(reconcile);
      return () => {
        if (subscribers.delete(subscriber)) void enqueue(reconcile);
      };
    },
  };

  let shutting: Promise<void> | undefined;
  const shutdown = async (call: EngineCall): Promise<void> => {
    closed = true;
    endAll();
    lifetime.abort();
    if (!live && queued === 0) return;
    const boundMs = Math.max(1, Math.floor(Math.min(FRAME_STOP_ON_CLOSE_MS, call.timeoutMs / 2)));
    const signal = AbortSignal.any([call.signal, AbortSignal.timeout(boundMs)]);
    await raceAbort(enqueue(async () => (live && !signal.aborted ? stopCapture({ signal, timeoutMs: boundMs, origin: call.origin }) : undefined)), signal, 'stopping live frames');
    if (live && unstopped !== undefined) throw unstopped.failure;
  };

  return {
    route,
    clear,
    shutdown: (call) => (shutting ??= shutdown(call)),
  };
}

interface Bounds {
  readonly maxFps?: number | undefined;
  readonly maxLongSide?: number | undefined;
}

function widens(active: Bounds, wanted: Bounds): boolean {
  const wider = (running: number | undefined, asked: number | undefined): boolean => running !== undefined && (asked === undefined || asked > running);
  return wider(active.maxFps, wanted.maxFps) || wider(active.maxLongSide, wanted.maxLongSide);
}

function backgroundCall(): EngineCall {
  return { signal: new AbortController().signal, timeoutMs: FRAME_CALL_MS, origin: 'test' };
}

function tell(hook: () => void): void {
  try {
    hook();
  } catch {
  }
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
