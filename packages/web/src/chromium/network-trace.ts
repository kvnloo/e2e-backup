/**
 * Network observation over CDP: translates each page, frame, and worker
 * session's `Network` events into the shared network trace
 * (`../network-trace.ts`), which decides what is reported, so Chromium and
 * the Playwright browsers apply the same rules.
 *
 * Requests are keyed by protocol request id across every watched session: a
 * frame navigation can start in its parent's session and finish in the
 * out-of-process frame's own.
 */

import type { EngineEvent } from '@e2e-dev/core/engine';
import type { Protocol } from 'devtools-protocol';
import { BODY_READ_TIMEOUT_MS, createNetworkTrace, raceTimeout, type BodyRead, type NetworkTrace, type RequestTiming, type ResponseFacts } from '../network-trace.ts';
import type { Session } from './cdp/connection.ts';

/** One request hop as this module tracks it; a redirect starts a new one under the same protocol id. */
interface TracedRequest {
  readonly requestId: string;
  /** The session that announced the request, whose target the events are reported for. */
  readonly session: Session;
  readonly report: (event: EngineEvent) => void;
  readonly method: string;
  readonly url: string;
  resourceType: string;
  /** Runner clock at `requestWillBeSent`, for step attribution. */
  readonly startedAtMs: number;
  /** The browser's monotonic clock, in seconds, at the start and at the latest event, so durations never see clock skew. */
  readonly startTimestamp: number;
  lastTimestamp: number;
  /** Decoded body bytes received so far, from `Network.dataReceived`. */
  bodyBytes: number;
  /** The session that reported the transfer finished, which holds the body. */
  finishedOn?: Session;
}

function timingOf(request: TracedRequest): RequestTiming {
  return {
    startedAt: new Date(request.startedAtMs).toISOString(),
    durationMs: Math.max(0, Math.round((request.lastTimestamp - request.startTimestamp) * 1000)),
  };
}

/** Lowercases header names; repeated headers already arrive joined by Chromium. */
function headersOf(headers: Protocol.Network.Headers): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value)]));
}

/**
 * Reads a finished body with `Network.getResponseBody` within
 * `BODY_READ_TIMEOUT_MS` and `maxBytes` (declared and received alike), from
 * the session that finished the transfer and then the one that started it. A target that closed or a body
 * Chromium evicted rejects; that degrades to metadata alone.
 */
function startBoundedBodyRead(request: TracedRequest, maxBytes: number, declaredBytes: number | undefined): BodyRead {
  const measured = request.bodyBytes > 0 ? request.bodyBytes : undefined;
  const wireBytes = measured ?? declaredBytes;
  // A stale or small `Content-Length` must not let a larger body through: whichever exceeds the cap stops the read.
  if (wireBytes === undefined || Math.max(measured ?? 0, declaredBytes ?? 0) > maxBytes) {
    return { result: Promise.resolve({ bytes: undefined, wireBytes }), settled: Promise.resolve() };
  }
  const { requestId, session } = request;
  const finishedOn = request.finishedOn ?? session;
  const read = finishedOn.send('Network.getResponseBody', { requestId }).catch((cause: unknown) => {
    if (finishedOn === session) throw cause;
    return session.send('Network.getResponseBody', { requestId });
  });
  const settled = read.then(() => undefined, () => undefined);
  const result = raceTimeout(read, Date.now() + BODY_READ_TIMEOUT_MS).then((body) => {
    if (body === undefined) return { bytes: undefined, wireBytes };
    // A text body arrives decoded by Chromium, so it is UTF-8 here whatever charset the response declared.
    const bytes = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8');
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return { bytes: undefined, wireBytes };
    return { bytes, wireBytes, ...(body.base64Encoded ? {} : { charset: 'utf-8' }) };
  });
  return { result, settled };
}

/** The handle's network trace over every CDP session it watches. */
export class CdpNetworkTrace {
  private readonly requests = new Map<string, TracedRequest>();
  private readonly trace: NetworkTrace<TracedRequest>;

  constructor(options: { readonly traced: boolean }) {
    this.trace = createNetworkTrace<TracedRequest>((event, request) => request.report(event), options, timingOf);
  }

  /**
   * Watches `session`'s `Network` events, reporting through `report`.
   * Install before `Network.enable`. Requests a tab started while
   * `isLeftOut()` (another client's, or a previous document's) are never
   * tracked. Returns the unsubscribe.
   */
  watch(session: Session, report: (event: EngineEvent) => void, isLeftOut: () => boolean): () => void {
    const { requests, trace } = this;
    const forget = (requestId: string): TracedRequest | undefined => {
      const request = requests.get(requestId);
      requests.delete(requestId);
      return request;
    };
    const off = [
      session.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse, type, timestamp, initiator }) => {
        const previous = requests.get(requestId);
        if (previous !== undefined) {
          // Chromium reuses the id only for a redirect's next hop; anything else is the same request announced again.
          if (redirectResponse === undefined) return;
          previous.lastTimestamp = timestamp;
          trace.response(previous, this.facts(previous, redirectResponse));
          trace.finished(previous);
          requests.delete(requestId);
        }
        // CORS preflights are the browser's own, as Playwright leaves them out.
        if (initiator.type === 'preflight' || isLeftOut()) return;
        requests.set(requestId, {
          requestId,
          session,
          report,
          method: request.method,
          url: request.url,
          resourceType: (type ?? 'Other').toLowerCase(),
          startedAtMs: Date.now(),
          startTimestamp: timestamp,
          lastTimestamp: timestamp,
          bodyBytes: 0,
        });
      }),
      session.on('Network.responseReceived', ({ requestId, response, type, timestamp }) => {
        const request = requests.get(requestId);
        if (request === undefined) return;
        if (isLeftOut()) {
          requests.delete(requestId);
          return;
        }
        request.lastTimestamp = timestamp;
        request.resourceType = type.toLowerCase();
        trace.response(request, this.facts(request, response));
      }),
      session.on('Network.dataReceived', ({ requestId, dataLength }) => {
        const request = requests.get(requestId);
        if (request !== undefined) request.bodyBytes += dataLength;
      }),
      session.on('Network.loadingFinished', ({ requestId, timestamp }) => {
        const request = forget(requestId);
        if (request === undefined) return;
        request.lastTimestamp = timestamp;
        request.finishedOn = session;
        trace.finished(request);
      }),
      session.on('Network.loadingFailed', ({ requestId, errorText, timestamp }) => {
        const request = forget(requestId);
        if (request === undefined) return;
        request.lastTimestamp = timestamp;
        trace.failed(request, errorText || 'failed', { method: request.method, url: request.url, resourceType: request.resourceType });
      }),
      session.onDetach(() => {
        // A closed tab or frame never finishes what it had in flight.
        for (const [requestId, request] of requests) {
          if (request.session !== session) continue;
          requests.delete(requestId);
          trace.abandon(request);
        }
      }),
    ];
    return () => {
      for (const remove of off) remove();
    };
  }

  /** Drains in-flight body reads within the shared bounded budget, then reports still-open responses status-only; never throws. */
  flush(signal: AbortSignal): Promise<void> {
    return this.trace.flush(signal);
  }

  private facts(request: TracedRequest, response: Protocol.Network.Response): ResponseFacts {
    return {
      method: request.method,
      url: response.url,
      status: response.status,
      statusText: response.statusText,
      resourceType: request.resourceType,
      headers: headersOf(response.headers),
      readBody: (maxBytes, declaredBytes) => startBoundedBodyRead(request, maxBytes, declaredBytes),
    };
  }
}
