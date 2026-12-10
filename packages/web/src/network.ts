/**
 * Network observation on one Playwright `BrowserContext`: reports failed
 * requests and error responses unconditionally (for the app log), and when
 * the handle is traced also reports completed API/document requests with
 * timing and bounded response bodies.
 *
 * Rides Playwright's `response` and `requestfailed` subscriptions directly
 * (no extra CDP `Network.enable` session). Designed as a shared module so
 * future request trackers can reuse the same cancellation/favicon rules.
 */

import type { BrowserContext, Request, Response } from 'playwright-core';
import { obj, type EngineEvent } from '@e2e-dev/core/engine';

/** Resource types included for 2xx/3xx responses when tracing; static subresources are skipped unless they fail. */
const TRACED_RESOURCE_TYPES: ReadonlySet<string> = new Set(['fetch', 'xhr', 'document', 'eventsource', 'ping']);
/** HTTP statuses that never carry a response body. */
const NO_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
/** Max milliseconds to wait for an async response body read before emitting metadata alone. */
const BODY_READ_TIMEOUT_MS = 250;
/** Max milliseconds `flush()` waits to drain already in-flight reads before giving up. */
const FLUSH_TIMEOUT_MS = 500;
/** Raw byte read cap for failed (4xx/5xx) response bodies before core redacts and clips. */
const MAX_ERROR_RAW_BODY_BYTES = 64 * 1024;
/** Raw byte read cap for small 2xx/3xx JSON response bodies before core redacts and clips. */
const MAX_INFO_RAW_BODY_BYTES = 32 * 1024;
/** Conservative compression factor applied to wire size before inflating compressed responses. */
const COMPRESSED_WIRE_DIVISOR = 8;

/**
 * Whether a failed request is one the browser cancelled because the page
 * moved on, not the app failing: Chromium's and Firefox's abort codes, and
 * WebKit's text, read the way Playwright reads each browser's cancellation.
 */
function isCancelled(errorText: string): boolean {
  return errorText === 'net::ERR_ABORTED' || errorText === 'NS_BINDING_ABORTED' || errorText.includes('cancelled');
}

/** Whether `url` uses `http:` or `https:` (response bodies are never read from `file:` or other local schemes). */
function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** A browser's own request for a site icon the app never served: noise on every page of most apps. */
function isMissingFavicon(response: Response): boolean {
  if (response.status() !== 404) return false;
  try {
    return new URL(response.url()).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}

/** Extracts the lowercased media type without parameters (e.g. `application/json`). */
function mediaTypeOf(contentType: string | undefined): string | undefined {
  if (contentType === undefined) return undefined;
  const media = contentType.split(';', 1)[0]?.trim().toLowerCase();
  return media === undefined || media === '' ? undefined : media;
}

function isJsonMediaType(mediaType: string | undefined): boolean {
  return mediaType === 'application/json' || mediaType?.endsWith('+json') === true;
}

function isTextLikeMediaType(mediaType: string | undefined): boolean {
  return (
    isJsonMediaType(mediaType) ||
    mediaType?.startsWith('text/') === true ||
    mediaType === 'application/xml' ||
    mediaType?.endsWith('+xml') === true ||
    mediaType === 'application/x-www-form-urlencoded'
  );
}

/** Parses a non-negative integer `Content-Length` header value, if present. */
function declaredContentLength(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Computes request start timestamp and elapsed duration from Playwright's timing record. */
function timingOf(request: Request): { readonly startedAt: string; readonly durationMs: number } {
  const timing = request.timing();
  if (Number.isFinite(timing.startTime) && timing.startTime > 0) {
    // Prefer browser-relative offsets (`responseEnd`, then `responseStart`) so remote browser
    // clock skew never distorts durations; fall back to wall-clock diff only when neither is set.
    const elapsed =
      timing.responseEnd >= 0
        ? timing.responseEnd
        : timing.responseStart >= 0
          ? timing.responseStart
          : Date.now() - timing.startTime;
    return {
      startedAt: new Date(timing.startTime).toISOString(),
      durationMs: Math.max(0, Math.round(elapsed)),
    };
  }
  return { startedAt: new Date().toISOString(), durationMs: 0 };
}

/** Races `promise` against a deadline; swallows rejections and returns `undefined` on failure or timeout. */
async function raceTimeout<T>(promise: Promise<T>, deadlineMs: number): Promise<T | undefined> {
  // Attach `.catch` before any early return or race so a late rejection never surfaces as unhandled.
  const safe = promise.catch(() => undefined);
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<T | undefined>([
      safe,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Awaits `response.finished()` or an early `requestfailed` signal within `deadlineMs`. */
function waitTransfer(
  response: Response,
  failed: Promise<string>,
  deadlineMs: number,
): Promise<string | null | undefined> {
  return raceTimeout(
    Promise.race<string | null>([
      response.finished().then(
        (err) => (err instanceof Error ? err.message : null),
        (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
      ),
      failed,
    ]),
    deadlineMs,
  );
}

/**
 * Reads `response.body()` within `BODY_READ_TIMEOUT_MS` and `maxBytes`; swallows rejections and timeouts.
 * When `Content-Length` is absent (e.g. chunked transfer encoding), waits for completion and checks
 * `request.sizes().responseBodySize` against `maxWireBytes` first so oversized payloads are never
 * pulled over IPC into Node.
 */
async function readBoundedBody(
  response: Response,
  failed: Promise<string>,
  maxBytes: number,
  maxWireBytes: number,
  declaredBytes: number | undefined,
): Promise<{ readonly bytes: Buffer | undefined; readonly wireBytes: number | undefined; readonly failure: string | undefined }> {
  const deadlineMs = Date.now() + BODY_READ_TIMEOUT_MS;
  let wireBytes = declaredBytes;
  if (declaredBytes === undefined) {
    const outcome = await waitTransfer(response, failed, deadlineMs);
    if (typeof outcome === 'string') return { bytes: undefined, wireBytes: undefined, failure: outcome };
    if (outcome !== null) return { bytes: undefined, wireBytes: undefined, failure: undefined };
    const sizes = await raceTimeout(response.request().sizes(), deadlineMs);
    if (sizes === undefined || sizes.responseBodySize < 0) return { bytes: undefined, wireBytes: undefined, failure: undefined };
    wireBytes = sizes.responseBodySize > 0 ? sizes.responseBodySize : undefined;
    if (sizes.responseBodySize === 0 || sizes.responseBodySize > maxWireBytes) {
      return { bytes: undefined, wireBytes, failure: undefined };
    }
  }
  const bytes = await raceTimeout(response.body(), deadlineMs);
  if (bytes === undefined) {
    const failure = response.request().failure()?.errorText;
    if (failure !== undefined) return { bytes: undefined, wireBytes, failure };
    const outcome = await waitTransfer(response, failed, deadlineMs);
    return { bytes: undefined, wireBytes, failure: typeof outcome === 'string' ? outcome : undefined };
  }
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) {
    return { bytes: undefined, wireBytes, failure: undefined };
  }
  return { bytes, wireBytes: bytes.byteLength, failure: undefined };
}

/** Handle returned by `installNetworkTrace` so `flush` can drain in-flight body reads before teardown. */
export interface NetworkTraceHandle {
  flush(signal: AbortSignal): Promise<void>;
}

/**
 * Installs network listeners on `context` and emits `type: 'network'` events.
 * Always reports failed requests and 4xx/5xx responses; when `traced` is true,
 * also reports 2xx/3xx API/document requests with timing and bounded bodies.
 */
export function installNetworkTrace(
  context: BrowserContext,
  report: (event: EngineEvent) => void,
  options: { readonly traced: boolean },
): NetworkTraceHandle {
  const inFlight = new Set<Promise<void>>();
  /** Ensures each Playwright `Request` produces at most one terminal network event. */
  const reported = new WeakSet<Request>();
  /** Wakes an in-flight response task immediately when Playwright reports `requestfailed` mid-transfer. */
  const pendingFailure = new WeakMap<Request, (errorText: string) => void>();
  /** True while `flush()` is draining so overlapping background requests cannot extend teardown. */
  let flushing = false;
  // Preserves response arrival order when concurrent bounded body reads finish out of order.
  let order: Promise<void> = Promise.resolve();

  const emitOnce = (request: Request, event: EngineEvent): void => {
    if (reported.has(request)) return;
    reported.add(request);
    report(event);
  };

  const enqueue = (run: () => void | Promise<void>): void => {
    const task = order.then(run, run);
    order = task;
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  };

  const emitFailure = (request: Request, failure: string, startedAt: string, minDurationMs: number): void => {
    if (isCancelled(failure)) {
      reported.add(request);
      return;
    }
    const settled = timingOf(request);
    emitOnce(request, {
      type: 'network',
      method: request.method(),
      url: request.url(),
      error: failure,
      resourceType: request.resourceType(),
      startedAt,
      durationMs: Math.max(minDurationMs, settled.durationMs),
    });
  };

  context.on('requestfailed', (request) => {
    const failure = request.failure()?.errorText ?? 'failed';
    const wake = pendingFailure.get(request);
    if (wake !== undefined) {
      pendingFailure.delete(request);
      wake(failure);
      return;
    }
    if (reported.has(request)) return;
    if (isCancelled(failure)) return;
    const url = request.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return;
    const timing = timingOf(request);
    const event: EngineEvent = {
      type: 'network',
      method: request.method(),
      url,
      error: failure,
      resourceType: request.resourceType(),
      startedAt: timing.startedAt,
      durationMs: timing.durationMs,
    };
    if (inFlight.size === 0) emitOnce(request, event);
    else enqueue(() => emitOnce(request, event));
  });

  context.on('response', (response) => {
    const status = response.status();
    const request = response.request();
    const url = response.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return;
    const resourceType = request.resourceType();
    const isError = status >= 400;
    if (isError) {
      if (isMissingFavicon(response)) return;
    } else {
      if (!options.traced || !TRACED_RESOURCE_TYPES.has(resourceType)) return;
    }

    const headers = response.headers();
    const contentType = mediaTypeOf(headers['content-type']);
    const declaredBytes = declaredContentLength(headers['content-length']);
    const encoding = headers['content-encoding']?.trim().toLowerCase();
    const isCompressed = encoding !== undefined && encoding !== '' && encoding !== 'identity';
    const disposition = headers['content-disposition']?.toLowerCase() ?? '';
    const isAttachment = disposition.includes('attachment');
    const isStream = contentType === 'text/event-stream' || resourceType === 'eventsource';
    const method = request.method();
    const timing = timingOf(request);

    const maxBytes = isError ? MAX_ERROR_RAW_BODY_BYTES : MAX_INFO_RAW_BODY_BYTES;
    const maxWireBytes = isCompressed ? Math.floor(maxBytes / COMPRESSED_WIRE_DIVISOR) : maxBytes;
    const bodyEligible =
      options.traced &&
      !flushing &&
      isHttpUrl(url) &&
      method !== 'HEAD' &&
      !NO_BODY_STATUSES.has(status) &&
      !isAttachment &&
      !isStream &&
      (declaredBytes === undefined || declaredBytes <= maxWireBytes) &&
      (isError ? contentType === undefined || isTextLikeMediaType(contentType) : isJsonMediaType(contentType));

    const emitEvent = (responseBytes: number | undefined, responseBody: string | undefined, finalDurationMs: number): void => {
      emitOnce(request, obj({
        type: 'network' as const,
        method,
        url,
        status,
        resourceType,
        startedAt: timing.startedAt,
        durationMs: finalDurationMs,
        contentType,
        responseBytes,
        responseBody,
      }));
    };

    if (!options.traced || flushing || isAttachment || isStream) {
      if (inFlight.size === 0) emitEvent(declaredBytes, undefined, timing.durationMs);
      else enqueue(() => emitEvent(declaredBytes, undefined, timing.durationMs));
      return;
    }

    const failed = new Promise<string>((resolve) => {
      pendingFailure.set(request, resolve);
    });

    if (!bodyEligible) {
      // Wait briefly for transfer completion so `responseEnd` is populated and aborted transfers emit once.
      const transfer = waitTransfer(response, failed, Date.now() + BODY_READ_TIMEOUT_MS);
      enqueue(async () => {
        try {
          const outcome = await transfer;
          if (typeof outcome === 'string' && (!isError || !isCancelled(outcome))) {
            emitFailure(request, outcome, timing.startedAt, timing.durationMs);
            return;
          }
          const settledTiming = timingOf(request);
          emitEvent(declaredBytes, undefined, Math.max(timing.durationMs, settledTiming.durationMs));
        } finally {
          pendingFailure.delete(request);
        }
      });
      return;
    }

    // Start reading the body right away, but emit in response-arrival order.
    const reading = readBoundedBody(response, failed, maxBytes, maxWireBytes, declaredBytes);
    enqueue(async () => {
      try {
        const { bytes, wireBytes, failure } = await reading;
        if (failure !== undefined && (!isError || !isCancelled(failure))) {
          emitFailure(request, failure, timing.startedAt, timing.durationMs);
          return;
        }
        let body: string | undefined;
        if (bytes !== undefined) {
          // When content-type was omitted on an error response, skip binary payloads containing NUL bytes.
          const looksBinary = contentType === undefined && bytes.includes(0);
          if (!looksBinary) body = new TextDecoder().decode(bytes);
        }
        const settledTiming = timingOf(request);
        emitEvent(wireBytes ?? declaredBytes, body, Math.max(timing.durationMs, settledTiming.durationMs));
      } finally {
        pendingFailure.delete(request);
      }
    });
  });

  return {
    async flush(signal: AbortSignal): Promise<void> {
      if (inFlight.size === 0 || signal.aborted) return;
      flushing = true;
      const pending = [...inFlight];
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(FLUSH_TIMEOUT_MS)]);
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<void>((resolve) => {
        if (deadline.aborted) {
          resolve();
          return;
        }
        onAbort = () => resolve();
        deadline.addEventListener('abort', onAbort, { once: true });
      });
      try {
        await Promise.race([Promise.allSettled(pending).then(() => undefined), aborted]);
      } finally {
        flushing = false;
        if (onAbort !== undefined) deadline.removeEventListener('abort', onAbort);
      }
    },
  };
}
