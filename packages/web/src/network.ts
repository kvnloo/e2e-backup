/**
 * Network observation on one Playwright `BrowserContext` (Firefox and
 * WebKit): translates Playwright's `request`, `response`, `requestfinished`,
 * and `requestfailed` events into the shared network trace
 * (`network-trace.ts`), which decides what is reported.
 *
 * Rides Playwright's own subscriptions directly (no extra CDP `Network.enable` session).
 */

import type { BrowserContext, Request, Response } from 'playwright-core';
import type { EngineEvent } from '@e2e-dev/core/engine';
import type { BrowserName } from './browser-connection.ts';
import { BODY_READ_TIMEOUT_MS, createNetworkTrace, raceTimeout, type BodyRead, type RequestTiming } from './network-trace.ts';

/**
 * Computes request start timestamp (preferring runner clock `observedStartMs` for step attribution) and
 * elapsed duration, up to the failure when the request `failed`.
 */
function timingOf(request: Request, observedStartMs: number | undefined, failed: boolean): RequestTiming {
  const timing = request.timing();
  const hasTimingStart = Number.isFinite(timing.startTime) && timing.startTime > 0;
  const startMs = observedStartMs ?? (hasTimingStart ? timing.startTime : undefined);
  if (startMs === undefined) return { startedAt: new Date().toISOString(), durationMs: 0 };
  return { startedAt: new Date(startMs).toISOString(), durationMs: Math.max(0, Math.round(elapsedMs(timing, hasTimingStart, startMs, failed))) };
}

/**
 * Prefers browser-relative offsets (`responseEnd`, then `responseStart`) so remote browser
 * clock skew never distorts durations; falls back to wall-clock diff only when neither is set.
 */
function elapsedMs(timing: ReturnType<Request['timing']>, hasTimingStart: boolean, startMs: number, failed: boolean): number {
  if (failed) {
    // Firefox ends a failed transfer at its header time (`responseEnd` equals `responseStart`), which is not when it failed.
    if (hasTimingStart && timing.responseEnd >= 0 && timing.responseEnd > timing.responseStart) return timing.responseEnd;
    return Date.now() - startMs;
  }
  if (hasTimingStart && timing.responseEnd >= 0) return timing.responseEnd;
  if (hasTimingStart && timing.responseStart >= 0) return timing.responseStart;
  return Date.now() - startMs;
}

/**
 * Starts reading `response.body()` within `BODY_READ_TIMEOUT_MS` and `maxBytes` after the transfer has finished;
 * swallows rejections (such as a tab closing during IPC) and timeouts.
 * When `Content-Length` is absent (e.g. chunked transfer encoding), checks `request.sizes().responseBodySize`
 * against `maxBytes` first so oversized payloads are never pulled over IPC into Node.
 * Only Firefox hands over the bytes as they came: WebKit decodes a text body itself and
 * gives it back as UTF-8, so its declared charset must not decode it again.
 */
function startBoundedBodyRead(response: Response, maxBytes: number, declaredBytes: number | undefined, browserName: BrowserName): BodyRead {
  const pendingIpc: Promise<unknown>[] = [];
  const track = <T>(promise: Promise<T>): Promise<T | undefined> => {
    const safe = promise.catch(() => undefined);
    pendingIpc.push(safe);
    return safe;
  };
  const result = (async () => {
    const deadlineMs = Date.now() + BODY_READ_TIMEOUT_MS;
    let wireBytes = declaredBytes;
    if (declaredBytes === undefined) {
      const sizes = await raceTimeout(track(response.request().sizes()), deadlineMs);
      if (sizes === undefined || sizes.responseBodySize < 0) return { bytes: undefined, wireBytes: undefined };
      wireBytes = sizes.responseBodySize > 0 ? sizes.responseBodySize : undefined;
      if (sizes.responseBodySize === 0 || sizes.responseBodySize > maxBytes) {
        return { bytes: undefined, wireBytes };
      }
    }
    const bytes = await raceTimeout(track(response.body()), deadlineMs);
    if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
      return { bytes: undefined, wireBytes };
    }
    return {
      bytes,
      wireBytes: browserName === 'firefox' ? bytes.byteLength : (wireBytes ?? bytes.byteLength),
      ...(browserName === 'firefox' ? {} : { charset: 'utf-8' }),
    };
  })();
  const settled = result.then(() => Promise.allSettled(pendingIpc)).then(() => undefined);
  return { result, settled };
}

/** Handle returned by `installNetworkTrace` so `flush` can drain in-flight body reads before teardown. */
export interface NetworkTraceHandle {
  flush(signal: AbortSignal): Promise<void>;
}

/**
 * Installs network listeners on `context` and emits `type: 'network'` events.
 * Always reports failed requests and 4xx/5xx responses; when `traced` is true,
 * also reports completed 2xx/3xx API/document requests with timing and bounded bodies.
 */
export function installNetworkTrace(
  context: BrowserContext,
  report: (event: EngineEvent) => void,
  options: { readonly traced: boolean; readonly browserName: BrowserName },
): NetworkTraceHandle {
  /** Runner-clock start timestamp per Playwright `Request` so delayed body reads stay on their originating step. */
  const requestStartMs = new WeakMap<Request, number>();
  const failed = new WeakSet<Request>();
  const trace = createNetworkTrace<Request>((event) => report(event), options, (request) => timingOf(request, requestStartMs.get(request), failed.has(request)));

  context.on('request', (request) => {
    requestStartMs.set(request, Date.now());
  });
  context.on('requestfailed', (request) => {
    failed.add(request);
    trace.failed(request, request.failure()?.errorText ?? 'failed', { method: request.method(), url: request.url(), resourceType: request.resourceType() });
  });
  context.on('requestfinished', (request) => trace.finished(request));
  context.on('response', (response) => {
    const request = response.request();
    trace.response(request, {
      method: request.method(),
      url: response.url(),
      status: response.status(),
      statusText: response.statusText(),
      resourceType: request.resourceType(),
      headers: response.headers(),
      readBody: (maxBytes, declaredBytes) => startBoundedBodyRead(response, maxBytes, declaredBytes, options.browserName),
    });
  });

  return { flush: (signal) => trace.flush(signal) };
}
