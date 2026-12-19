/**
 * The network trace both web backends share: which requests a handle
 * reports, when a 4xx/5xx body is read, and the single terminal outcome
 * each request gets. Always reports failed requests and 4xx/5xx responses
 * (for the app log); when the handle is traced, also reports completed
 * API/document requests with timing and bounded bodies on 4xx/5xx.
 *
 * The Playwright adapter (`network.ts`, Firefox and WebKit) and the CDP one
 * (`chromium/network-trace.ts`) only translate their events into these
 * calls, so both backends apply the same rules.
 */

import type { EngineEvent } from '@e2e-dev/core/engine';

/** Resource types included for 2xx/3xx responses when tracing; static subresources are skipped unless they fail. */
// `navigator.sendBeacon()` is `ping` in Chromium and `beacon` in Firefox and WebKit.
const TRACED_RESOURCE_TYPES: ReadonlySet<string> = new Set(['fetch', 'xhr', 'document', 'eventsource', 'ping', 'beacon']);
/** HTTP statuses that never carry a response body. */
const NO_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
/** Max milliseconds to wait for an async response body read before emitting metadata alone. */
export const BODY_READ_TIMEOUT_MS = 250;
/** Max milliseconds a 4xx/5xx response is held for its transfer to finish before it reports status-only, so the app log never waits for the attempt to end. */
const OPEN_ERROR_RESPONSE_MS = 500;
/** Max milliseconds `flush()` waits to drain already in-flight reads before giving up. */
const FLUSH_TIMEOUT_MS = 500;
/** Raw byte read cap for failed (4xx/5xx) response bodies before core redacts and clips. */
const MAX_ERROR_RAW_BODY_BYTES = 64 * 1024;
/** Max concurrent async body reads allowed at once; excess responses emit metadata only. */
const MAX_CONCURRENT_BODY_READS = 8;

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
  const protocol = URL.parse(url)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}

/** A browser's own request for a site icon the app never served: noise on every page of most apps. */
function isMissingFavicon(status: number, url: string): boolean {
  return status === 404 && URL.parse(url)?.pathname === '/favicon.ico';
}

/** Extracts the lowercased media type without parameters (e.g. `application/json`). */
function mediaTypeOf(contentType: string | undefined): string | undefined {
  if (contentType === undefined) return undefined;
  const media = contentType.split(';', 1)[0]?.trim().toLowerCase();
  return media === undefined || media === '' ? undefined : media;
}

/** The `charset` parameter of a `Content-Type`, unquoted, if any. */
function charsetOf(contentType: string | undefined): string | undefined {
  const match = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? '');
  return match?.[1];
}

/** Decodes body bytes with `charset`, or UTF-8 when it is missing or no encoding `TextDecoder` knows. */
function decodeBody(bytes: Uint8Array, charset: string | undefined): string {
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

function isTextLikeMediaType(mediaType: string | undefined): boolean {
  return (
    mediaType === 'application/json' ||
    mediaType?.endsWith('+json') === true ||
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

/** Races `promise` against a deadline; swallows rejections and returns `undefined` on failure or timeout. */
export async function raceTimeout<T>(promise: Promise<T>, deadlineMs: number): Promise<T | undefined> {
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

/** When a request started (runner clock, for step attribution) and how long it has taken so far. */
export interface RequestTiming {
  readonly startedAt: string;
  readonly durationMs: number;
}

/**
 * A bounded body read. `result` resolves by the read deadline so metadata
 * emits promptly; `settled` waits for every underlying protocol call so the
 * concurrency slot is only released once the browser is done.
 */
export interface BodyRead {
  /** `charset` is set when the backend already decoded the body and re-encoded it (CDP text bodies are UTF-8). */
  readonly result: Promise<{ readonly bytes: Uint8Array | undefined; readonly wireBytes: number | undefined; readonly charset?: string }>;
  readonly settled: Promise<void>;
}

/** What a backend knows about a response at headers time. */
export interface ResponseFacts {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  /** Empty when the protocol carries none (HTTP/2). */
  readonly statusText: string;
  /** Lowercase resource type as Playwright names it (`fetch`, `xhr`, `document`, ...). */
  readonly resourceType: string;
  /** Response headers keyed by lowercased name. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Starts reading the finished body within `maxBytes`; called at most once, after the transfer finished. */
  readonly readBody: (maxBytes: number, declaredBytes: number | undefined) => BodyRead;
}

/** What a request that failed before any response was seen reports. */
interface RequestFacts {
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
}

/** The per-request calls a backend adapter makes, keyed by its own request object. */
export interface NetworkTrace<R extends object> {
  /** Response headers arrived. */
  response(request: R, facts: ResponseFacts): void;
  /** The transfer completed. */
  finished(request: R): void;
  /** The request failed (or was cancelled) with the browser's error text. */
  failed(request: R, failure: string, facts: RequestFacts): void;
  /** The request's page or session went away: reports a still-open held response as a status-only row now. */
  abandon(request: R): void;
  /** Drains in-flight body reads within a bounded budget, then reports still-open held responses status-only. */
  flush(signal: AbortSignal): Promise<void>;
}

/** Response metadata held from headers until the transfer finishes or fails, which fixes the terminal outcome. */
interface PendingResponse {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly statusText: string | undefined;
  readonly isError: boolean;
  readonly resourceType: string;
  readonly contentType: string | undefined;
  readonly charset: string | undefined;
  readonly declaredBytes: number | undefined;
  readonly bodyEligible: boolean;
  readonly timing: RequestTiming;
  readonly readBody: ResponseFacts['readBody'];
}

/**
 * Creates the shared network trace. `report` receives each event with the
 * request it is for; `timing` reads a request's start and elapsed time,
 * called at headers and again when the request ends.
 */
export function createNetworkTrace<R extends object>(
  report: (event: EngineEvent, request: R) => void,
  options: { readonly traced: boolean },
  timing: (request: R) => RequestTiming,
): NetworkTrace<R> {
  const inFlight = new Set<Promise<void>>();
  /**
   * Tracks what has been emitted per request:
   * - `'headers'`: early status-only row (stream, attachment, untraced error, or flushed while still open).
   *   A later non-cancellation failure (e.g. `ERR_INCOMPLETE_CHUNKED_ENCODING`) still emits;
   *   a later finish does not duplicate the status row.
   * - `'terminal'`: completed response or failure outcome.
   */
  const reported = new WeakMap<R, 'headers' | 'terminal'>();
  /** Traced responses waiting on finish or failure; drained on `flush()` if still open. */
  const pendingResponses = new Map<R, PendingResponse>();
  /** Bounds how long a held 4xx/5xx response waits for its transfer; cleared by whatever ends the request first. */
  const openErrorTimers = new Map<R, ReturnType<typeof setTimeout>>();
  /** True while `flush()` is draining so overlapping background requests cannot extend teardown. */
  let flushing = false;
  /** Number of concurrent body reads currently active. */
  let activeBodyReads = 0;
  // Preserves completion order when concurrent bounded body reads finish out of order.
  let order: Promise<void> = Promise.resolve();

  const emitOnce = (request: R, event: EngineEvent, kind: 'headers' | 'terminal'): void => {
    const prior = reported.get(request);
    if (prior === 'terminal') return;
    if (kind === 'headers' && prior !== undefined) return;
    reported.set(request, kind);
    report(event, request);
  };

  const enqueue = (run: () => void | Promise<void>): void => {
    const task = order.then(run, run);
    order = task;
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  };

  /** Runs `run` immediately when no body reads are in flight, or queues it in arrival order behind them. */
  const runInOrder = (run: () => void): void => {
    if (inFlight.size === 0) run();
    else enqueue(run);
  };

  const emitResponse = (
    request: R,
    entry: PendingResponse,
    responseBytes: number | undefined,
    responseBody: string | undefined,
    finalDurationMs: number,
    kind: 'headers' | 'terminal',
  ): void => {
    emitOnce(
      request,
      {
        type: 'network',
        method: entry.method,
        url: entry.url,
        status: entry.status,
        ...(entry.statusText === undefined ? {} : { statusText: entry.statusText }),
        resourceType: entry.resourceType,
        startedAt: entry.timing.startedAt,
        durationMs: finalDurationMs,
        ...(entry.contentType === undefined ? {} : { contentType: entry.contentType }),
        ...(responseBytes === undefined ? {} : { responseBytes }),
        ...(responseBody === undefined ? {} : { responseBody }),
      },
      kind,
    );
  };

  const settledDuration = (request: R, entry: PendingResponse): number => Math.max(entry.timing.durationMs, timing(request).durationMs);

  const clearOpenTimer = (request: R): void => {
    const timer = openErrorTimers.get(request);
    if (timer === undefined) return;
    clearTimeout(timer);
    openErrorTimers.delete(request);
  };

  /** Reports a still-open held response as a status-only row so it never vanishes from the trace or app log. */
  const emitOpen = (request: R): void => {
    clearOpenTimer(request);
    const entry = pendingResponses.get(request);
    if (entry === undefined) return;
    pendingResponses.delete(request);
    emitResponse(request, entry, entry.declaredBytes, undefined, settledDuration(request, entry), 'headers');
  };

  return {
    response(request, facts) {
      const { status, url, resourceType } = facts;
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      const isError = status >= 400;
      if (isError && isMissingFavicon(status, url)) return;
      if (!isError && (!options.traced || !TRACED_RESOURCE_TYPES.has(resourceType))) return;

      const { headers } = facts;
      const contentType = mediaTypeOf(headers['content-type']);
      const declaredBytes = declaredContentLength(headers['content-length']);
      const encoding = headers['content-encoding']?.trim().toLowerCase();
      const isCompressed = encoding !== undefined && encoding !== '' && encoding !== 'identity';
      const isAttachment = (headers['content-disposition']?.toLowerCase() ?? '').includes('attachment');
      const isStream = contentType === 'text/event-stream' || resourceType === 'eventsource';
      // Capture response bodies on 4xx/5xx error responses only (never 2xx/3xx) so unregistered
      // app-issued tokens or PII in passing API responses never land in trace artifacts.
      const bodyEligible =
        options.traced &&
        !flushing &&
        isError &&
        !isCompressed &&
        isHttpUrl(url) &&
        facts.method !== 'HEAD' &&
        !NO_BODY_STATUSES.has(status) &&
        !isAttachment &&
        !isStream &&
        (declaredBytes === undefined || declaredBytes <= MAX_ERROR_RAW_BODY_BYTES) &&
        (contentType === undefined || isTextLikeMediaType(contentType));

      const entry: PendingResponse = {
        method: facts.method,
        url,
        status,
        statusText: facts.statusText === '' ? undefined : facts.statusText,
        isError,
        resourceType,
        contentType,
        charset: charsetOf(headers['content-type']),
        declaredBytes,
        bodyEligible,
        timing: timing(request),
        readBody: facts.readBody,
      };

      if (!options.traced || isAttachment || isStream) {
        runInOrder(() => emitResponse(request, entry, declaredBytes, undefined, entry.timing.durationMs, 'headers'));
        return;
      }

      // Hold until finish, failure, or `flush()` so every request produces one terminal outcome.
      clearOpenTimer(request);
      pendingResponses.set(request, entry);
      if (isError) {
        // A body the server stalls on never finishes; report the error status-only rather than at the attempt's end.
        const timer = setTimeout(() => {
          openErrorTimers.delete(request);
          // Claim the pending entry synchronously so a finish arriving while earlier reads drain cannot race it.
          const held = pendingResponses.get(request);
          if (held === undefined) return;
          pendingResponses.delete(request);
          const durationMs = settledDuration(request, held);
          runInOrder(() => emitResponse(request, held, held.declaredBytes, undefined, durationMs, 'headers'));
        }, OPEN_ERROR_RESPONSE_MS);
        timer.unref?.();
        openErrorTimers.set(request, timer);
      }
    },

    finished(request) {
      clearOpenTimer(request);
      const entry = pendingResponses.get(request);
      if (entry === undefined) return;
      pendingResponses.delete(request);
      const durationMs = settledDuration(request, entry);

      if (!entry.bodyEligible || flushing || activeBodyReads >= MAX_CONCURRENT_BODY_READS) {
        runInOrder(() => emitResponse(request, entry, entry.declaredBytes, undefined, durationMs, 'terminal'));
        return;
      }

      // Transfer is already complete: read the bounded 4xx/5xx body while preserving order.
      // Hold the concurrency slot until the underlying protocol calls settle, even if the read deadline fires first.
      activeBodyReads += 1;
      let reading: BodyRead;
      try {
        reading = entry.readBody(MAX_ERROR_RAW_BODY_BYTES, entry.declaredBytes);
      } catch {
        reading = { result: Promise.resolve({ bytes: undefined, wireBytes: undefined }), settled: Promise.resolve() };
      }
      void reading.settled.catch(() => undefined).finally(() => {
        activeBodyReads -= 1;
      });
      enqueue(async () => {
        const { bytes, wireBytes, charset } = await reading.result.catch(() => ({ bytes: undefined, wireBytes: undefined, charset: undefined }));
        let body: string | undefined;
        // When content-type was omitted on an error response, skip binary payloads containing NUL bytes.
        if (bytes !== undefined && !(entry.contentType === undefined && bytes.includes(0))) body = decodeBody(bytes, charset ?? entry.charset);
        emitResponse(request, entry, wireBytes ?? entry.declaredBytes, body, durationMs, 'terminal');
      });
    },

    failed(request, failure, facts) {
      clearOpenTimer(request);
      const entry = pendingResponses.get(request);
      pendingResponses.delete(request);
      if (reported.get(request) === 'terminal') return;
      if (isCancelled(failure)) {
        if (entry?.isError === true) {
          // Resource loaders (e.g. <script>) cancel body reads on 4xx/5xx; keep the HTTP error status.
          const durationMs = settledDuration(request, entry);
          runInOrder(() => emitResponse(request, entry, entry.declaredBytes, undefined, durationMs, 'terminal'));
        } else {
          // Queue behind any pending `'headers'` row for this request so an attachment or stream status is not dropped.
          runInOrder(() => {
            reported.set(request, 'terminal');
          });
        }
        return;
      }
      const url = entry?.url ?? facts.url;
      if (url.startsWith('data:') || url.startsWith('blob:')) return;
      const settled = timing(request);
      const event: EngineEvent = {
        type: 'network',
        method: entry?.method ?? facts.method,
        url,
        ...(entry === undefined ? {} : { status: entry.status }),
        ...(entry?.statusText === undefined ? {} : { statusText: entry.statusText }),
        error: failure,
        resourceType: entry?.resourceType ?? facts.resourceType,
        startedAt: entry?.timing.startedAt ?? settled.startedAt,
        durationMs: Math.max(entry?.timing.durationMs ?? 0, settled.durationMs),
        ...(entry?.contentType === undefined ? {} : { contentType: entry.contentType }),
        ...(entry?.declaredBytes === undefined ? {} : { responseBytes: entry.declaredBytes }),
      };
      runInOrder(() => emitOnce(request, event, 'terminal'));
    },

    abandon(request) {
      clearOpenTimer(request);
      if (pendingResponses.has(request)) runInOrder(() => emitOpen(request));
    },

    async flush(signal) {
      flushing = true;
      try {
        if (inFlight.size > 0 && !signal.aborted) {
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
            if (onAbort !== undefined) deadline.removeEventListener('abort', onAbort);
          }
        }
        // Emit status-only rows for responses whose transfer is still open at flush time,
        // so stalled 5xx responses or open streaming fetches never vanish from trace/appLog.
        for (const request of pendingResponses.keys()) emitOpen(request);
      } finally {
        flushing = false;
      }
    },
  };
}
