/**
 * Attempt-scoped passive request tracking (`context.trackRequests`): records
 * matching page requests across every tab and replacement context so tests can
 * wait after the action, inspect call history, and assert counts without
 * intercepting traffic through `context.route`.
 *
 * Everything here is shared by both web backends. The Playwright adapter
 * (`network.ts`, Firefox and WebKit) and the CDP one
 * (`chromium/request-tracker.ts`) only translate their network events into
 * `RequestTrackerHub` calls and read bodies for `TrackedResponseSource`.
 */

import { types } from 'node:util';
import {
  raceAbort,
  rejectUnknownOptions,
  TestError,
  timeoutOption,
  waitDeadline,
  withTimeout,
  type EngineStepFactory,
  type WebResponse,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { RouteMatcher, WebRequest } from './browser.ts';
import { declaredContentLength, isHttpUrl, mediaTypeOf, NO_BODY_STATUSES } from './network-trace.ts';
import { callTimedOut } from './operation-budget.ts';
import { patternLabel, routeMethodMatches, toWaitPattern } from './route-pattern.ts';
import { BackgroundHandlers, isClassified, message as causeMessage } from './support.ts';

/** Max requests one tracker retains so a runaway polling page cannot exhaust memory. */
const MAX_TRACKED_REQUESTS = 2_000;
/** Max raw bytes eagerly buffered for one response body; larger bodies fall back to live reads. */
const MAX_CAPTURE_BODY_BYTES = 512 * 1024;
/** Max total eagerly buffered response body bytes across one tracker. */
const MAX_TRACKER_BODY_BYTES = 16 * 1024 * 1024;
/** Max milliseconds background eager body capture waits before leaving the body to an on-demand read. */
const EAGER_BODY_TIMEOUT_MS = 2_000;
/** Max observed requests listed in an assertion or timeout diagnostic message. */
const MAX_DIAGNOSTIC_REQUESTS = 8;

/** Options for `context.trackRequests`. */
export interface TrackRequestsOptions {
  /**
   * Eagerly buffer bounded `http(s)` response bodies as responses arrive so
   * `response.body()`, `response.text()`, and `response.json()` keep working
   * after the page navigates or evicts its network buffer. Defaults to `true`.
   */
  readonly captureBodies?: boolean;
}

/** Options for `tracker.waitFor`. */
export interface TrackedRequestWaitOptions {
  /** Maximum milliseconds to wait. Defaults to `config.actionTimeout`, capped by the test deadline. */
  readonly timeout?: number;
  /**
   * When `waitFor` resolves:
   * - `'settled'` (default): once a response arrives or the request fails.
   * - `'request'`: as soon as the page sends the request, before any response arrives.
   */
  readonly stage?: 'request' | 'settled';
}

/**
 * One page request recorded by `context.trackRequests`, together with its
 * outcome. Extends `WebRequest` so `url`, `method`, `headers`, and `postData`
 * sit directly on the entry.
 */
export interface TrackedRequest extends WebRequest {
  /** Browser resource classification (`'fetch'`, `'xhr'`, `'document'`, ...). */
  readonly resourceType: string;
  /** ISO-8601 timestamp when the request started. */
  readonly startedAt: string;
  /** Elapsed milliseconds once a response or failure settled; `undefined` while pending. */
  readonly durationMs?: number;
  /** Lifecycle state of this request at the moment the snapshot was read. */
  readonly state: 'pending' | 'responded' | 'failed';
  /** The response once headers arrived; `undefined` while pending or when the request failed first, so narrow it before `expect(entry.response).toBeOK()`. */
  readonly response?: WebResponse;
  /** Browser failure text (e.g. `'net::ERR_CONNECTION_REFUSED'`, `'net::ERR_ABORTED'`) when `state === 'failed'`. */
  readonly error?: string;
}

/** A live request log returned by `context.trackRequests`. */
export interface RequestTracker {
  /** Immutable snapshot of all recorded matching requests, in request-start order. */
  requests(): readonly TrackedRequest[];
  /** Number of matching requests seen so far; keeps counting past the 2,000 entries `requests()` retains. */
  readonly count: number;
  /** First recorded matching request, or `undefined` if none yet. */
  first(): TrackedRequest | undefined;
  /** Most recent recorded matching request, or `undefined` if none yet. */
  last(): TrackedRequest | undefined;
  /** Matching request at 0-based `index` (negative indices count from the end), or `undefined`. */
  at(index: number): TrackedRequest | undefined;
  /**
   * Waits for the next unconsumed matching request (cursor-based; sees
   * requests already recorded before `waitFor()` was called).
   */
  waitFor(options?: TrackedRequestWaitOptions): Promise<TrackedRequest>;
  waitFor(
    predicate: (entry: TrackedRequest) => boolean | Promise<boolean>,
    options?: TrackedRequestWaitOptions,
  ): Promise<TrackedRequest>;
  /** Clears recorded requests and resets the wait cursor without stopping tracking. */
  clear(): void;
  /** Stops recording new requests. Previously recorded requests remain readable. Idempotent. */
  stop(): Promise<void>;
  /** Stops tracking on `await using`. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** Pattern shapes accepted by `context.trackRequests`. */
export type TrackRequestsPattern =
  | string
  | RegExp
  | RouteMatcher
  | ((request: WebRequest) => boolean);

/** What a backend knows about one request when the page sends it. */
interface TrackedRequestFacts {
  readonly request: WebRequest;
  /** Lowercase resource type as Playwright names it (`fetch`, `xhr`, `document`, ...). */
  readonly resourceType: string;
  /** ISO-8601 start time. */
  readonly startedAt: string;
}

/** The outcome of a bounded eager body read: the bytes, the failure that ended the transfer, or neither when the body was too large, unknown, or slow. */
export interface BodyCapture {
  readonly bytes?: Buffer;
  readonly failure?: string;
}

/** One response as a backend hands it to the trackers: what arrived with the headers, and how to read the body. */
export interface TrackedResponseSource {
  readonly url: string;
  readonly status: number;
  /** Empty when the protocol carries none (HTTP/2). */
  readonly statusText: string;
  /** Response headers keyed by lowercased name. */
  readonly headers: Readonly<Record<string, string>>;
  /** Milliseconds from the request start to the response. */
  readonly durationMs: number;
  /** Reads the body once the transfer ends, by `deadlineMs`, leaving out a body larger than `maxBytes`. Never rejects. */
  capture(maxBytes: number, deadlineMs: number): Promise<BodyCapture>;
  /** Reads the whole body on demand; rejects with the reason it cannot. */
  read(): Promise<Buffer>;
}

/** One active tracker registered on `RequestTrackerHub`. */
interface TrackerSink {
  onRequest(key: object, facts: TrackedRequestFacts): void;
  onResponse(key: object, source: TrackedResponseSource): void;
  onRequestFailed(key: object, errorText: string, durationMs: number): void;
  onDispose(): void;
}

/**
 * Per-handle hub between a backend's network events and the active
 * `RequestTracker`s. A backend adds each request source it serves (a
 * Playwright `BrowserContext`, a CDP session), replacement contexts
 * included; a source's listeners are installed only once a tracker is
 * active, so a test that tracks nothing pays nothing.
 */
export class RequestTrackerHub {
  private readonly sinks = new Set<TrackerSink>();
  private readonly disposers = new Set<() => void>();
  /** Sources added while no tracker was active, bound by the next tracker. */
  private readonly unbound = new Set<() => void>();
  private disposed = false;

  constructor(private readonly handlers: BackgroundHandlers) {}

  /** Whether the owning browser handle has been disposed. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Whether any tracker is registered; a backend ignores a new request while none is. */
  get active(): boolean {
    return this.sinks.size > 0;
  }

  /**
   * Adds a request source. `bind` installs its listeners, which stay for the
   * source's life: it runs at once while a tracker is active, else when the
   * next tracker registers. Returns the removal of a source not yet bound.
   */
  addSource(bind: () => void): () => void {
    if (this.disposed) return () => undefined;
    if (this.active) {
      bind();
      return () => undefined;
    }
    this.unbound.add(bind);
    return () => void this.unbound.delete(bind);
  }

  /** Subscribes `listener` to handle disposal independently of network tracking; returns an unsubscribe function. */
  onDispose(listener: () => void): () => void {
    if (this.disposed) {
      listener();
      return () => undefined;
    }
    this.disposers.add(listener);
    return () => {
      this.disposers.delete(listener);
    };
  }

  /** Registers a tracker sink, binding every waiting source, and returns an idempotent detach function. */
  register(sink: TrackerSink): () => void {
    if (this.disposed) {
      sink.onDispose();
      return () => undefined;
    }
    this.sinks.add(sink);
    const waiting = [...this.unbound];
    this.unbound.clear();
    for (const bind of waiting) bind();
    return () => {
      this.sinks.delete(sink);
    };
  }

  /**
   * The page sent a request. `key` is the backend's own object for this hop
   * (a redirect starts a new one), the same in `response` and `failed`.
   */
  request(key: object, facts: TrackedRequestFacts): void {
    for (const sink of Array.from(this.sinks)) sink.onRequest(key, facts);
  }

  /** A hop's response headers arrived. */
  response(key: object, source: TrackedResponseSource): void {
    for (const sink of Array.from(this.sinks)) sink.onResponse(key, source);
  }

  /** A hop failed, or the page cancelled it, with the browser's error text. */
  failed(key: object, errorText: string, durationMs: number): void {
    for (const sink of Array.from(this.sinks)) sink.onRequestFailed(key, errorText, durationMs);
  }

  /** Reports an error thrown by a tracker's synchronous filter predicate so it surfaces on the next step. */
  latchPredicateError(cause: unknown): void {
    this.handlers.fail(
      isClassified(cause)
        ? cause
        : new TestError('ACTION_FAILED', `trackRequests predicate failed: ${causeMessage(cause)}`, { cause }),
    );
  }

  /** Detaches all trackers and aborts pending waits when the handle closes. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unbound.clear();
    const activeSinks = [...this.sinks];
    this.sinks.clear();
    const activeDisposers = [...this.disposers];
    this.disposers.clear();
    for (const sink of activeSinks) sink.onDispose();
    for (const notify of activeDisposers) notify();
  }
}

/** Whether a `Content-Disposition` header declares the `attachment` disposition type (ignoring filename parameters). */
function isAttachmentDisposition(contentDisposition: string | undefined): boolean {
  if (contentDisposition === undefined) return false;
  return contentDisposition.split(';', 1)[0]?.trim().toLowerCase() === 'attachment';
}

/** Whether `value` is a Promise/thenable (used to catch async filter predicates passed to `trackRequests`). */
function isThenable(value: unknown): boolean {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/** Validates `options` passed to `context.trackRequests`. */
export function parseTrackRequestsOptions(options: unknown): { readonly captureBodies: boolean } {
  if (options === undefined) return { captureBodies: true };
  rejectUnknownOptions('context.trackRequests', options as object, ['captureBodies']);
  const captureBodies = (options as TrackRequestsOptions).captureBodies;
  if (captureBodies !== undefined && typeof captureBodies !== 'boolean') {
    throw new TestError('INVALID_ARGUMENT', 'context.trackRequests option captureBodies must be a boolean');
  }
  return { captureBodies: captureBodies ?? true };
}

/** Masks query and fragment values on a string pattern so signed query tokens never enter step labels or diagnostics. */
function maskPatternString(raw: string): string {
  const queryIdx = raw.indexOf('?');
  const hashIdx = raw.indexOf('#');
  if (queryIdx === -1 && hashIdx === -1) return raw;
  if (queryIdx !== -1 && (hashIdx === -1 || queryIdx < hashIdx)) {
    return `${raw.slice(0, queryIdx)}?…${hashIdx !== -1 ? '#…' : ''}`;
  }
  return `${raw.slice(0, hashIdx)}#…`;
}

/** Diagnostic-safe step/error label for a `context.trackRequests` pattern. */
export function trackPatternLabel(pattern: unknown): string {
  if (pattern === undefined) return '"**/*"';
  if (typeof pattern === 'string') return JSON.stringify(maskPatternString(pattern));
  if (types.isRegExp(pattern)) return 'RegExp';
  if (typeof pattern === 'object' && pattern !== null && 'method' in pattern && 'url' in pattern) {
    const { method, url } = pattern as { method?: unknown; url?: unknown };
    if (typeof method === 'string') {
      if (typeof url === 'string') {
        return `${method.toUpperCase()} ${JSON.stringify(maskPatternString(url))}`;
      }
      if (types.isRegExp(url)) {
        return `${method.toUpperCase()} RegExp`;
      }
    }
  }
  return patternLabel(pattern);
}

/** Compiles a `context.trackRequests` pattern into a synchronous predicate and a safe step label. */
export function compileTrackPattern(
  pattern: TrackRequestsPattern | undefined,
  baseHref: () => string,
): { readonly matches: (request: WebRequest) => boolean; readonly label: string } {
  if (pattern === undefined) {
    return { matches: () => true, label: '"**/*"' };
  }
  const normalized = toWaitPattern('context.trackRequests', pattern);
  const label = trackPatternLabel(pattern);
  if (typeof normalized === 'function') {
    return {
      matches: (request) => {
        const result: unknown = normalized(request);
        if (isThenable(result)) {
          // Swallow any eventual rejection so it never surfaces as unhandled.
          void Promise.resolve(result).catch(() => undefined);
          throw new TestError(
            'INVALID_ARGUMENT',
            'context.trackRequests filter predicate must be synchronous; use tracker.waitFor(predicate) for async matching',
          );
        }
        return Boolean(result);
      },
      label,
    };
  }
  let compiled: ReturnType<typeof urlPattern>;
  try {
    compiled = urlPattern(normalized.url, baseHref);
  } catch (cause) {
    if (!(cause instanceof TestError) || cause.code !== 'INVALID_ARGUMENT') throw cause;
    // The glob as written can carry a signed query or fragment: name it by the masked label, keeping only the problem.
    const problem = cause.message.startsWith('URL glob "') ? cause.message.slice(cause.message.lastIndexOf('"') + 2) : 'is not a valid URL glob';
    throw new TestError('INVALID_ARGUMENT', `context.trackRequests URL glob ${label} ${problem}`);
  }
  return {
    matches: (request) => compiled.matches(request.url) && routeMethodMatches(normalized, request.method),
    label,
  };
}

/** Validates `tracker.waitFor` arguments (optional predicate + optional `{ timeout, stage }`). */
function parseWaitArgs(
  first: unknown,
  second: unknown,
): {
  readonly predicate: ((entry: TrackedRequest) => boolean | Promise<boolean>) | undefined;
  readonly stage: 'request' | 'settled';
  readonly options: TrackedRequestWaitOptions | undefined;
} {
  let predicate: ((entry: TrackedRequest) => boolean | Promise<boolean>) | undefined;
  let options: TrackedRequestWaitOptions | undefined;
  if (typeof first === 'function') {
    predicate = first as (entry: TrackedRequest) => boolean | Promise<boolean>;
    options = second as TrackedRequestWaitOptions | undefined;
  } else {
    if (second !== undefined) {
      throw new TestError('INVALID_ARGUMENT', 'tracker.waitFor takes (options?) or (predicate, options?)');
    }
    options = first as TrackedRequestWaitOptions | undefined;
  }
  rejectUnknownOptions('tracker.waitFor', options, ['timeout', 'stage']);
  timeoutOption(options);
  const stage = options?.stage ?? 'settled';
  if (stage !== 'request' && stage !== 'settled') {
    throw new TestError('INVALID_ARGUMENT', `tracker.waitFor stage must be "request" or "settled", got ${JSON.stringify(stage)}`);
  }
  return { predicate, stage, options };
}

/** Masks query and fragment values in diagnostic URLs so unregistered signed tokens never enter failure logs. */
function diagnosticUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const base = `${parsed.origin}${parsed.pathname}`;
    const query = parsed.search === '' ? '' : '?…';
    const hash = parsed.hash === '' ? '' : '#…';
    return `${base}${query}${hash}`;
  } catch {
    return raw.split(/[?#]/, 1)[0] ?? raw;
  }
}

/**
 * Formats recorded requests for assertion and timeout failure messages.
 * Includes only method, redacted URL (origin + path, query/fragment values
 * masked), and status, state, or error (never headers, `postData`, or response
 * bodies), and caps the list length.
 */
function formatObserved(entries: readonly InternalEntry[], totalMatched: number): string {
  const retained = entries.length;
  const dropped = totalMatched - retained;
  const heading =
    dropped > 0
      ? `${totalMatched} requests (${retained} retained; ${dropped} dropped after the ${MAX_TRACKED_REQUESTS}-request retention cap)`
      : `${retained} ${retained === 1 ? 'request' : 'requests'}`;
  if (retained === 0) return heading;
  const shown = entries.slice(-MAX_DIAGNOSTIC_REQUESTS);
  const offset = retained - shown.length;
  const lines = shown.map((entry, idx) =>
    `  ${offset + idx + 1}. ${entry.request.method} ${diagnosticUrl(entry.request.url)} (${outcomeOf(entry)})`);
  const omitted = offset > 0 ? [`  ... ${offset} earlier ${offset === 1 ? 'request' : 'requests'} omitted`] : [];
  return [heading, ...omitted, ...lines].join('\n');
}

/** An entry's outcome as a diagnostic reads it: the status, the failure, or `pending`. */
function outcomeOf(entry: InternalEntry): string {
  if (entry.state === 'responded') return String(entry.responseStatus ?? '');
  if (entry.state === 'failed') return `failed: ${entry.error ?? 'failed'}`;
  return 'pending';
}

/** Mutable internal record for one tracked request; exposed only via immutable `TrackedRequest` snapshots. */
interface InternalEntry {
  readonly request: WebRequest;
  readonly resourceType: string;
  readonly startedAt: string;
  durationMs: number | undefined;
  state: 'pending' | 'responded' | 'failed';
  responseStatus: number | undefined;
  response: WebResponse | undefined;
  loadBody: (() => Promise<Buffer>) | undefined;
  error: string | undefined;
  consumed: boolean;
}

/** A `WebResponse` over `base`'s metadata whose readers all go through `body`. */
function responseView(base: Pick<WebResponse, 'url' | 'status' | 'statusText' | 'headers'>, body: () => Promise<Buffer>): WebResponse {
  const text = async (): Promise<string> => new TextDecoder().decode(await body());
  return {
    url: base.url,
    status: base.status,
    ok: base.status >= 200 && base.status <= 299,
    statusText: base.statusText,
    headers: base.headers,
    body,
    // oxlint-disable-next-line e2e/no-unchecked-json -- public API: the caller names T, unknown by default
    json: async <T = unknown>() => JSON.parse(await text()) as T,
    text,
  };
}

/** Builds one `RequestTracker` attached to `hub`, recording steps through `step`. */
export function createRequestTracker(
  hub: RequestTrackerHub,
  step: EngineStepFactory,
  pattern: { readonly matches: (request: WebRequest) => boolean; readonly label: string },
  trackerOptions: { readonly captureBodies: boolean },
): RequestTracker {
  const entries: InternalEntry[] = [];
  let byRequest = new WeakMap<object, InternalEntry>();
  const listeners = new Set<() => void>();
  let totalMatched = 0;
  let cursor = 0;
  let generation = 0;
  let pendingCount = 0;
  let stopped = false;
  let bodyBudget = { remaining: MAX_TRACKER_BODY_BYTES };

  const notify = (): void => {
    for (const wake of Array.from(listeners)) wake();
  };

  const advanceCursor = (): void => {
    while (cursor < entries.length && entries[cursor]!.consumed) cursor += 1;
  };

  const readTrackedBody = step({ name: 'context.trackRequests.body' }, (call, load: () => Promise<Buffer>) => {
    const waitMs = Math.round(waitDeadline(call.timeoutMs).remaining());
    return raceAbort(
      withTimeout(load(), waitMs, () => new TestError('ACTION_FAILED', `trackRequests: response body did not finish within ${waitMs}ms`)),
      call.signal,
      'trackRequests body',
    );
  });

  /** Builds a `WebResponse` backed by an optional eager bounded capture and a lazy fallback reader. */
  const buildResponse = (
    source: TrackedResponseSource,
    eager: Promise<BodyCapture> | undefined,
    immediateEmpty: boolean,
  ): { readonly response: WebResponse; readonly load: () => Promise<Buffer> } => {
    // This generation's budget, as the eager capture spends it.
    const activeBudget = bodyBudget;
    let live: Promise<Buffer> | undefined;
    /**
     * Shares one read between concurrent readers. Its bytes stay for later
     * readers only within both body limits, which they then spend; a failure
     * is kept for every later reader.
     */
    const loadLive = async (): Promise<Buffer> => {
      if (live === undefined) {
        const reading: Promise<Buffer> = source.read().then(
          (bytes) => {
            if (bytes.byteLength <= MAX_CAPTURE_BODY_BYTES && bytes.byteLength <= activeBudget.remaining) {
              activeBudget.remaining -= bytes.byteLength;
            } else if (live === reading) {
              live = undefined;
            }
            return bytes;
          },
          (cause: unknown) => {
            throw new TestError('ACTION_FAILED', `trackRequests: response body could not be read: ${causeMessage(cause)}`);
          },
        );
        live = reading;
      }
      return Buffer.from(await live);
    };

    const load = async (): Promise<Buffer> => {
      if (immediateEmpty) return Buffer.alloc(0);
      if (eager !== undefined) {
        const result = await eager;
        if (result.bytes !== undefined) return Buffer.from(result.bytes);
        if (result.failure !== undefined) {
          throw new TestError('ACTION_FAILED', `trackRequests: response body could not be read: ${result.failure}`);
        }
      }
      return loadLive();
    };

    return { load, response: responseView(source, () => readTrackedBody(load)) };
  };

  /** Creates an immutable snapshot of `entry` (re-reads current state/response/error). */
  const snapshot = (entry: InternalEntry): TrackedRequest => ({
    url: entry.request.url,
    method: entry.request.method,
    headers: entry.request.headers,
    ...(entry.request.postData === undefined ? {} : { postData: entry.request.postData }),
    resourceType: entry.resourceType,
    startedAt: entry.startedAt,
    ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
    state: entry.state,
    ...(entry.response === undefined ? {} : { response: entry.response }),
    ...(entry.error === undefined ? {} : { error: entry.error }),
  });

  /** Starts the bounded eager read of a response body when the tracker keeps bodies and this one is worth keeping. */
  const startCapture = (source: TrackedResponseSource, resourceType: string, isRedirect: boolean): Promise<BodyCapture> | undefined => {
    if (!trackerOptions.captureBodies || isRedirect || !isHttpUrl(source.url)) return undefined;
    const { headers } = source;
    const declaredBytes = declaredContentLength(headers['content-length']);
    const isStream = mediaTypeOf(headers['content-type']) === 'text/event-stream' || resourceType === 'eventsource';
    if (isStream || isAttachmentDisposition(headers['content-disposition'])) return undefined;
    // This generation's budget, so a read that completes after `clear()` never spends the next one's.
    const activeBudget = bodyBudget;
    if (activeBudget.remaining <= 0 || (declaredBytes !== undefined && declaredBytes > MAX_CAPTURE_BODY_BYTES)) return undefined;
    return source.capture(MAX_CAPTURE_BODY_BYTES, Date.now() + EAGER_BODY_TIMEOUT_MS).then(
      ({ bytes, failure }): BodyCapture => {
        if (bytes === undefined) return failure === undefined ? {} : { failure };
        if (bytes.byteLength > MAX_CAPTURE_BODY_BYTES || bytes.byteLength > activeBudget.remaining) return {};
        activeBudget.remaining -= bytes.byteLength;
        return { bytes };
      },
      () => ({}),
    );
  };

  /** Settles a pending entry and lets a stopped tracker go once nothing it recorded is still in flight. */
  const settle = (): void => {
    pendingCount = Math.max(0, pendingCount - 1);
    if (stopped && pendingCount === 0) detach();
    notify();
  };

  const sink: TrackerSink = {
    onRequest(key, facts) {
      if (stopped) return;
      let matched: boolean;
      try {
        matched = pattern.matches(facts.request);
      } catch (cause) {
        hub.latchPredicateError(cause);
        notify();
        return;
      }
      if (!matched) return;
      totalMatched += 1;
      if (entries.length >= MAX_TRACKED_REQUESTS) {
        notify();
        return;
      }
      const entry: InternalEntry = {
        request: facts.request,
        resourceType: facts.resourceType,
        startedAt: facts.startedAt,
        durationMs: undefined,
        state: 'pending',
        responseStatus: undefined,
        response: undefined,
        loadBody: undefined,
        error: undefined,
        consumed: false,
      };
      entries.push(entry);
      byRequest.set(key, entry);
      pendingCount += 1;
      notify();
    },

    onResponse(key, source) {
      const entry = byRequest.get(key);
      if (entry === undefined || entry.state !== 'pending') return;
      const { status } = source;
      const isRedirect = status >= 300 && status < 400 && status !== 304;
      // Not a `Content-Length: 0` alone: a service worker can answer with a body and keep the network's headers.
      const immediateEmpty = NO_BODY_STATUSES.has(status) || entry.request.method === 'HEAD';
      const eager = immediateEmpty ? undefined : startCapture(source, entry.resourceType, isRedirect);
      const built = buildResponse(source, eager, immediateEmpty);
      entry.state = 'responded';
      entry.responseStatus = status;
      entry.durationMs = source.durationMs;
      entry.response = built.response;
      entry.loadBody = built.load;
      settle();
    },

    onRequestFailed(key, errorText, durationMs) {
      const entry = byRequest.get(key);
      if (entry === undefined || entry.state !== 'pending') return;
      entry.state = 'failed';
      entry.error = errorText;
      entry.durationMs = durationMs;
      settle();
    },

    onDispose() {
      stopped = true;
      pendingCount = 0;
      notify();
    },
  };

  const detach = hub.register(sink);

  const stopTracking = (): void => {
    if (stopped) return;
    stopped = true;
    // Keep listening only while already-recorded requests are still in flight so
    // they can settle instead of staying permanently pending; no new requests are added.
    if (pendingCount === 0) detach();
    notify();
  };

  /** Whether any future entry (or pending entry settling) can still satisfy a wait for `stage`. */
  const canStillArrive = (stage: 'request' | 'settled'): boolean => {
    if (hub.isDisposed) return false;
    if (!stopped) return true;
    if (stage === 'request') return false;
    return entries.some((entry, idx) => idx >= cursor && !entry.consumed && entry.state === 'pending');
  };

  const waitForStep = step<
    [first?: unknown, second?: unknown],
    TrackedRequest
  >(
    {
      name: 'context.trackRequests.waitFor',
      label: (first) => (typeof first === 'function' ? 'predicate' : pattern.label),
      verifies: true,
      timeout: (first, second) => {
        const opts = typeof first === 'function' ? second : first;
        return typeof opts === 'object' && opts !== null ? timeoutOption(opts as { timeout?: number }) : undefined;
      },
    },
    async (call, first, second) => {
      const { predicate, stage } = parseWaitArgs(first, second);
      const deadline = waitDeadline(call.timeoutMs);
      const waitMs = Math.round(deadline.remaining());
      const timedOut = (): TestError =>
        new TestError(
          'ACTION_FAILED',
          `tracker.waitFor exceeded its timeout of ${waitMs}ms waiting for ${stage === 'request' ? 'a request' : 'a settled request'} matching ${pattern.label}\nobserved: ${formatObserved(entries, totalMatched)}`,
        );

      const evaluated = new WeakSet<InternalEntry>();
      const evaluating = new Map<InternalEntry, number>();
      let cancelWait = (): void => {};

      const hasCurrentEvaluation = (): boolean => {
        for (const gen of evaluating.values()) {
          if (gen === generation) return true;
        }
        return false;
      };

      const hasPendingCandidate = (): boolean =>
        stage === 'settled' && entries.some((entry, idx) => idx >= cursor && !entry.consumed && entry.state === 'pending');

      const hasUncheckedCandidate = (): boolean => {
        for (let i = cursor; i < entries.length; i += 1) {
          const entry = entries[i]!;
          if (entry.consumed || evaluated.has(entry) || evaluating.has(entry)) continue;
          if (stage === 'settled' && entry.state === 'pending') continue;
          return true;
        }
        return false;
      };

      try {
        return await withTimeout(
          new Promise<TrackedRequest>((resolve, reject) => {
            let settled = false;
            let offDispose = (): void => {};
            const predicateAbort = new AbortController();
            const cleanup = (): void => {
              if (settled) return;
              settled = true;
              predicateAbort.abort();
              offDispose();
              listeners.delete(scan);
              call.signal.removeEventListener('abort', onAbort);
            };
            cancelWait = cleanup;

            const finish = (outcome: { readonly value: TrackedRequest } | { readonly error: unknown }): void => {
              if (settled) return;
              cleanup();
              if ('value' in outcome) resolve(outcome.value);
              else reject(outcome.error);
            };

            const onAbort = (): void => {
              finish({ error: callTimedOut(call) ? timedOut() : call.signal.reason ?? timedOut() });
            };

            const claim = (entry: InternalEntry, view: TrackedRequest = snapshot(entry)): void => {
              if (call.signal.aborted) {
                onAbort();
                return;
              }
              if (deadline.remaining() <= 0) {
                finish({ error: timedOut() });
                return;
              }
              entry.consumed = true;
              advanceCursor();
              finish({ value: view });
            };

            const checkStopped = (): void => {
              if (settled) return;
              if (hub.isDisposed) {
                finish({
                  error: new TestError(
                    'ACTION_FAILED',
                    `tracker.waitFor: browser context was closed before a matching ${stage === 'request' ? 'request' : 'settled request'} arrived for ${pattern.label}\nobserved: ${formatObserved(entries, totalMatched)}`,
                  ),
                });
                return;
              }
              if (!canStillArrive(stage) && !hasCurrentEvaluation()) {
                finish({
                  error: new TestError(
                    'ACTION_FAILED',
                    `tracker.waitFor: tracker was stopped before a matching ${stage === 'request' ? 'request' : 'settled request'} arrived for ${pattern.label}\nobserved: ${formatObserved(entries, totalMatched)}`,
                  ),
                });
                return;
              }
              if (totalMatched > entries.length && !hasCurrentEvaluation() && !hasPendingCandidate() && !hasUncheckedCandidate()) {
                finish({
                  error: new TestError(
                    'ACTION_FAILED',
                    `tracker.waitFor: retained history reached its ${MAX_TRACKED_REQUESTS}-request limit (${totalMatched} matched); call tracker.clear() before waiting for later requests\nobserved: ${formatObserved(entries, totalMatched)}`,
                  ),
                });
              }
            };

            const scan = (): void => {
              if (settled) return;
              if (hub.isDisposed) {
                checkStopped();
                return;
              }
              const scanGeneration = generation;
              for (let i = cursor; i < entries.length; i += 1) {
                const entry = entries[i]!;
                if (entry.consumed || evaluated.has(entry) || evaluating.has(entry)) continue;
                if (stage === 'settled' && entry.state === 'pending') continue;
                if (predicate === undefined) {
                  claim(entry);
                  return;
                }
                evaluating.set(entry, scanGeneration);
                const returnedView = snapshot(entry);
                // Keep predicate body reads inside this `waitFor()` lifecycle (no independent recorded step)
                // and pass the lazy thunk so an already-aborted losing predicate never starts a Playwright read.
                const predicateView: TrackedRequest =
                  returnedView.response !== undefined && entry.loadBody !== undefined
                    ? {
                        ...returnedView,
                        response: responseView(returnedView.response, () =>
                          raceAbort(entry.loadBody!, predicateAbort.signal, 'trackRequests body'),
                        ),
                      }
                    : returnedView;
                void Promise.resolve()
                  .then(() => predicate(predicateView))
                  .then(
                    (matched) => {
                      evaluating.delete(entry);
                      evaluated.add(entry);
                      if (settled || hub.isDisposed) return;
                      if (scanGeneration !== generation) {
                        scan();
                        return;
                      }
                      if (Boolean(matched) && !entry.consumed) {
                        claim(entry, returnedView);
                        return;
                      }
                      checkStopped();
                    },
                    (cause: unknown) => {
                      evaluating.delete(entry);
                      evaluated.add(entry);
                      if (settled || hub.isDisposed) return;
                      if (scanGeneration !== generation) {
                        scan();
                        return;
                      }
                      finish({ error: cause });
                    },
                  );
              }
              checkStopped();
            };

            if (call.signal.aborted) {
              onAbort();
              return;
            }
            call.signal.addEventListener('abort', onAbort, { once: true });
            listeners.add(scan);
            offDispose = hub.onDispose(() => {
              scan();
            });
            if (!settled) scan();
          }),
          deadline.remaining(),
          timedOut,
        );
      } finally {
        // Ensure a timeout marks `settled = true` immediately so a late async
        // predicate can never consume an entry after `waitFor` has already rejected.
        cancelWait();
      }
    },
  );

  const stopStep = step({ name: 'context.trackRequests.stop', label: () => pattern.label }, async () => undefined);
  // Before the step: a step throws a pending handler failure without running its body, which must not leave the tracker subscribed.
  const stop = (): Promise<void> => {
    stopTracking();
    return stopStep();
  };

  return {
    requests: () => entries.map(snapshot),
    get count() {
      return totalMatched;
    },
    first: () => (entries.length === 0 ? undefined : snapshot(entries[0]!)),
    last: () => (entries.length === 0 ? undefined : snapshot(entries.at(-1)!)),
    at: (index) => {
      if (!Number.isInteger(index)) return undefined;
      const entry = entries.at(index);
      return entry === undefined ? undefined : snapshot(entry);
    },
    waitFor: waitForStep as RequestTracker['waitFor'],
    clear: () => {
      entries.length = 0;
      byRequest = new WeakMap<object, InternalEntry>();
      totalMatched = 0;
      cursor = 0;
      generation += 1;
      pendingCount = 0;
      bodyBudget = { remaining: MAX_TRACKER_BODY_BYTES };
      if (stopped) detach();
      notify();
    },
    stop,
    [Symbol.asyncDispose]: () => stop(),
  };
}
