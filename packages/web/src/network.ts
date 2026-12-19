/**
 * Network observation on one Playwright `BrowserContext` (Firefox and
 * WebKit): translates Playwright's `request`, `response`, `requestfinished`,
 * and `requestfailed` events into the shared network trace
 * (`network-trace.ts`) and the shared request trackers
 * (`request-tracker.ts`), which decide what is reported and recorded.
 *
 * Rides Playwright's own subscriptions directly (no extra CDP `Network.enable` session).
 */

import type { BrowserContext, Page, Request, Response } from 'playwright-core';
import type { EngineEvent } from '@e2e-dev/core/engine';
import type { WebRequest } from './browser.ts';
import type { BrowserName } from './browser-connection.ts';
import {
  BODY_READ_TIMEOUT_MS,
  createNetworkTrace,
  declaredContentLength,
  isTextLikeMediaType,
  mediaTypeOf,
  raceTimeout,
  type BodyRead,
  type RequestTiming,
} from './network-trace.ts';
import type { BodyCapture, RequestTrackerHub, TrackedResponseSource } from './request-tracker.ts';
import { message as causeMessage } from './support.ts';

/** The `WebRequest` over a Playwright request: one reading for routes, `waitForRequest`, and `trackRequests`. */
export function webRequest(request: Request): WebRequest {
  const postData = request.postData();
  return {
    url: request.url(),
    method: request.method(),
    headers: request.headers(),
    ...(postData === null ? {} : { postData }),
  };
}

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

/**
 * A transfer's failure as each body read waits for it. A waiter is dropped
 * once its read settles, so the bytes a read raced to get never stay
 * reachable through a failure that never comes.
 */
class TransferFailure {
  private failure: string | undefined;
  private readonly waiters = new Set<(failure: string) => void>();

  /** Records the failure and wakes every read waiting on it. */
  fail(failure: string): void {
    this.failure = failure;
    for (const wake of this.waiters) wake(failure);
    this.waiters.clear();
  }

  /** Runs `read` with a promise of the failure, which settles at once if the transfer already failed. */
  async during<T>(read: (failed: Promise<string>) => Promise<T>): Promise<T> {
    if (this.failure !== undefined) return read(Promise.resolve(this.failure));
    let wake!: (failure: string) => void;
    const failed = new Promise<string>((resolve) => { wake = resolve; });
    this.waiters.add(wake);
    try {
      return await read(failed);
    } finally {
      this.waiters.delete(wake);
    }
  }
}

/** Awaits `response.finished()` or an early failure within `deadlineMs`: `null` once finished, the failure text, or `undefined` for unknown. */
function waitTransfer(response: Response, failed: Promise<string>, deadlineMs: number): Promise<string | null | undefined> {
  return raceTimeout(
    Promise.race<string | null | undefined>([
      response.finished().then(
        (error) => (error instanceof Error ? response.request().failure()?.errorText : null),
        // `finished()` rejects when a tab closes before the transfer ends; only a failure Playwright recorded is one.
        () => response.request().failure()?.errorText,
      ),
      failed,
    ]),
    deadlineMs,
  );
}

/** A Playwright response as the trackers read it; `failure` reports the transfer failing. */
function trackedResponse(response: Response, failure: TransferFailure, startMs: number | undefined): TrackedResponseSource {
  const request = response.request();
  const headers = response.headers();
  // Not shared between the eager capture and a later read: bytes the tracker's budget refused must not stay reachable.
  const read = (): Promise<Buffer> =>
    response.body().catch((cause: unknown) => {
      throw new Error(request.failure()?.errorText ?? causeMessage(cause));
    });
  const capture = (maxBytes: number, deadlineMs: number): Promise<BodyCapture> => failure.during(async (failed) => {
    // A chunked binary body (an inline download or media) is measured before it is pulled over Playwright's IPC.
    if (declaredContentLength(headers['content-length']) === undefined && !isTextLikeMediaType(mediaTypeOf(headers['content-type']))) {
      const transfer = await waitTransfer(response, failed, deadlineMs);
      if (typeof transfer === 'string') return { failure: transfer };
      if (transfer !== null) return {};
      const sizes = await raceTimeout(request.sizes(), deadlineMs);
      if (sizes === undefined || sizes.responseBodySize < 0 || sizes.responseBodySize > maxBytes) return {};
    }
    const outcome = await raceTimeout(
      Promise.race([
        read().then((bytes): BodyCapture => ({ bytes }), (cause: unknown): BodyCapture => ({ failure: causeMessage(cause) })),
        failed.then((text): BodyCapture => ({ failure: text })),
      ]),
      deadlineMs,
    );
    if (outcome?.bytes === undefined) return outcome?.failure === undefined ? {} : { failure: outcome.failure };
    return outcome.bytes.byteLength > maxBytes ? {} : outcome;
  });
  return {
    url: response.url(),
    status: response.status(),
    statusText: response.statusText(),
    headers,
    durationMs: timingOf(request, startMs, false).durationMs,
    capture,
    read,
  };
}

/** The tab a request came from, when Playwright knows one: a service worker's request has none. */
function pageOf(request: Request): Page | undefined {
  try {
    return request.frame().page();
  } catch {
    return undefined;
  }
}

/** The failure text of a tracked request whose tab or context closed before its response arrived. */
const CLOSED_BEFORE_RESPONSE = 'the tab closed before the response arrived';

/**
 * Feeds `context`'s page requests to the request trackers while any is
 * active. A service worker's own requests and those of a tab `leftOut`
 * (another client's) stay out, as on Chromium.
 */
export function feedTrackedRequests(context: BrowserContext, hub: RequestTrackerHub, leftOut: (page: Page) => boolean): void {
  /** Runner-clock start per request, as `installNetworkTrace` keeps it, so a failure before headers has a duration. */
  const requestStartMs = new WeakMap<Request, number>();
  const failures = new WeakMap<Request, TransferFailure>();
  /** Tracked requests still waiting for headers, with their tab: Playwright reports nothing for them when it closes. */
  const awaitingHeaders = new Map<Request, Page | undefined>();
  const watchedPages = new WeakSet<Page>();

  const fail = (request: Request, errorText: string): void => {
    awaitingHeaders.delete(request);
    hub.failed(request, errorText, timingOf(request, requestStartMs.get(request), true).durationMs);
  };
  /** Fails what `page` (every tab when `undefined`) still had waiting for headers. */
  const abandon = (page: Page | undefined): void => {
    for (const [request, owner] of Array.from(awaitingHeaders)) {
      if (page === undefined || owner === page) fail(request, CLOSED_BEFORE_RESPONSE);
    }
  };

  context.on('request', (request) => {
    if (!hub.active || request.serviceWorker() !== null) return;
    const page = pageOf(request);
    if (page !== undefined && leftOut(page)) return;
    const startMs = Date.now();
    requestStartMs.set(request, startMs);
    awaitingHeaders.set(request, page);
    if (page !== undefined && !watchedPages.has(page)) {
      watchedPages.add(page);
      page.once('close', () => abandon(page));
    }
    hub.request(request, { request: webRequest(request), resourceType: request.resourceType(), startedAt: timingOf(request, startMs, false).startedAt });
  });
  context.on('response', (response) => {
    const request = response.request();
    awaitingHeaders.delete(request);
    if (!hub.active) return;
    const failure = new TransferFailure();
    failures.set(request, failure);
    hub.response(request, trackedResponse(response, failure, requestStartMs.get(request)));
  });
  context.on('requestfailed', (request) => {
    const errorText = request.failure()?.errorText ?? 'failed';
    failures.get(request)?.fail(errorText);
    failures.delete(request);
    fail(request, errorText);
  });
  context.on('close', () => abandon(undefined));
}
