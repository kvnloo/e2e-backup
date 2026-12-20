/**
 * A handle's one live frame capture, shared by every reader. Starts and
 * stops take turns in one queue, so a reader that attaches while the last
 * one's stop runs starts a new capture after it, and the engine never runs
 * two captures at once. A reader asking for a higher rate or a larger size
 * than the running capture restarts it wider; one leaving never narrows it.
 */

import type { EngineCall } from './contract.ts';
import type { EngineFrame, EngineFramesOptions } from './index.ts';
import { raceAbort } from './timing.ts';
import type { FrameStreamRoute, FrameSubscriber } from './surface.ts';

/** How long starting a capture, or stopping one no reader holds, may take. */
const FRAME_CALL_MS = 10_000;

/** The most a session's close waits for a capture to stop, so a slow stop never starves the handle's dispose. */
const FRAME_STOP_ON_CLOSE_MS = 5_000;

/** What a frame capture calls on the handle. */
export interface FrameCaptureParts {
  /** Whether the open handle declares `startFrames` and `stopFrames`. */
  readonly supported: () => boolean;
  readonly start: (options: EngineFramesOptions, call: EngineCall) => Promise<void>;
  /** Stops the capture; works while the session closes, as `shutdown` stops through it. */
  readonly stop: (call: EngineCall) => Promise<void>;
}

/** One handle's live frame capture and the route its readers attach through. */
export interface FrameCapture {
  readonly route: FrameStreamRoute;
  /** Drops cached frames held by the route and its readers when the active screen closes or resets. */
  clear(): void;
  /**
   * Ends every reader, refuses new ones, and stops a running capture, an
   * in-flight stop or start waited for first. Bounded by `call` and at most
   * half its budget; throws a stop that failed or outlived the bound.
   */
  shutdown(call: EngineCall): Promise<void>;
}

/** Builds the frame capture of one handle over `parts`. */
export function createFrameCapture(parts: FrameCaptureParts): FrameCapture {
  const subscribers = new Set<FrameSubscriber>();
  let closed = false;
  /** Whether the engine may run a capture: from a start call until a stop resolves, so a start that failed or timed out still counts. */
  let live = false;
  /** Whether the capture serves readers: from the start call until a stop begins or the start fails. */
  let running = false;
  /** The bounds the running capture started with. */
  let active: Bounds = {};
  /** The newest stop failure while the engine may still capture; cleared by a later stop that resolves. */
  let unstopped: { readonly failure: unknown } | undefined;
  /** Counts captures, so a frame a stopped capture pushes late is dropped. */
  let generation = 0;
  /** The newest frame of the running capture, for a reader that attaches to it. */
  let latest: EngineFrame | undefined;
  /** The end of the start and stop queue; never rejects. */
  let queue: Promise<void> = Promise.resolve();
  /** Queued starts and stops not yet finished. */
  let queued = 0;
  /** Aborts a start still running when the session closes. */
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
      // A start abandoned on its timeout may still finish in the engine; once closed, shutdown stops it in its own bound.
      if (!closed) await stopCapture(backgroundCall());
    }
  };

  /** Ends every reader with an engine-reported capture failure and stops the capture behind them. */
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

  /** The widest bounds any reader asks, unbounded when one asks none, so every reader gets at least what it asked for. */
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
    // Skipped once the bound passed: the handle may be disposed by then.
    await raceAbort(enqueue(async () => (live && !signal.aborted ? stopCapture({ signal, timeoutMs: boundMs, origin: call.origin }) : undefined)), signal, 'stopping live frames');
    if (live && unstopped !== undefined) throw unstopped.failure;
  };

  return {
    route,
    clear,
    shutdown: (call) => (shutting ??= shutdown(call)),
  };
}

/** What a capture starts with: its frame rate and image size ceilings. */
interface Bounds {
  readonly maxFps?: number | undefined;
  readonly maxLongSide?: number | undefined;
}

/** Whether `wanted` asks more than the running capture gives; a capture never restarts narrower, so a leaving reader causes no gap. */
function widens(active: Bounds, wanted: Bounds): boolean {
  const wider = (running: number | undefined, asked: number | undefined): boolean => running !== undefined && (asked === undefined || asked > running);
  return wider(active.maxFps, wanted.maxFps) || wider(active.maxLongSide, wanted.maxLongSide);
}

/** The call of a stop no reader waits for. */
function backgroundCall(): EngineCall {
  return { signal: new AbortController().signal, timeoutMs: FRAME_CALL_MS, origin: 'test' };
}

/** Calls a reader's hook, which must never fail the engine's push or the queue. */
function tell(hook: () => void): void {
  try {
    hook();
  } catch {
    // A reader is the harness's own; what it throws stays with it.
  }
}

/** Whether an engine pushed a frame of the contract's shape; anything else is dropped. */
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
