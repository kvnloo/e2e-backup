/**
 * Request tracking over CDP: translates the `Network` events of each page,
 * frame, and dedicated worker session into the shared request trackers
 * (`../request-tracker.ts`), which decide what is recorded, so Chromium and
 * the Playwright browsers apply the same rules.
 *
 * Requests are keyed by protocol request id across every watched session: a
 * frame navigation can start in its parent's session and finish in the
 * out-of-process frame's own. A service worker's session is never watched,
 * so its own fetches stay out, as Playwright leaves them out.
 */

import type { Protocol } from 'devtools-protocol';
import { raceTimeout } from '../network-trace.ts';
import { lowercaseNames } from '../protected-app.ts';
import type { RequestTrackerHub, TrackedResponseSource } from '../request-tracker.ts';
import type { Session } from './cdp/connection.ts';
import { requestView } from './network.ts';

/** What Chromium reports for the body of a redirect hop, which it never keeps. */
const REDIRECT_BODY = 'Response body is unavailable for redirect responses';

/** One request hop being tracked; a redirect ends it and starts the next under the same protocol id. */
interface Hop {
  readonly requestId: string;
  /** The session that announced the request. */
  readonly session: Session;
  /** The browser's monotonic clock, in seconds, so durations never see clock skew. */
  readonly startTimestamp: number;
  /** The runner's clock when the request was announced, for a tab that closes before the browser reports a time. */
  readonly announcedMs: number;
  /** Decoded body bytes received so far, from `Network.dataReceived`. */
  bodyBytes: number;
  /** Settles when the transfer ends: with the session that finished it, which holds the body, or with the failure text. */
  readonly ended: Promise<Session | string>;
  readonly end: (outcome: Session | string) => void;
}

/** Milliseconds between two of the browser's monotonic timestamps. */
function elapsedMs(hop: Hop, timestamp: number): number {
  return Math.max(0, Math.round((timestamp - hop.startTimestamp) * 1000));
}

/** Reads a finished body from the session that finished the transfer, then the one that started it. */
async function readBody(hop: Hop): Promise<Buffer> {
  const ended = await hop.ended;
  if (typeof ended === 'string') throw new Error(ended);
  const { requestId, session } = hop;
  const body = await ended.send('Network.getResponseBody', { requestId }).catch((cause: unknown) => {
    if (ended === session) throw cause;
    return session.send('Network.getResponseBody', { requestId });
  });
  // A text body arrives decoded by Chromium, whatever charset the response declared, so it is UTF-8 here.
  return Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8');
}

/** The handle's request trackers fed from every CDP session it watches. */
export class CdpRequestFeed {
  private readonly hops = new Map<string, Hop>();

  constructor(private readonly hub: RequestTrackerHub) {}

  /**
   * Watches `session` once a tracker is active (at once if one is), for the
   * rest of the session. Requests a tab started while `isLeftOut()` (another
   * client's, or a previous document's) are never tracked.
   */
  watch(session: Session, isLeftOut: () => boolean): void {
    const unwatched = this.hub.addSource(() => this.listen(session, isLeftOut));
    session.onDetach(unwatched);
  }

  private listen(session: Session, isLeftOut: () => boolean): void {
    const { hops, hub } = this;
    const forget = (requestId: string): Hop | undefined => {
      const hop = hops.get(requestId);
      hops.delete(requestId);
      return hop;
    };
    session.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse, type, timestamp, wallTime, initiator }) => {
      const previous = hops.get(requestId);
      if (previous !== undefined) {
        // Chromium reuses the id only for a redirect's next hop; anything else is the same request announced again.
        if (redirectResponse === undefined) return;
        hops.delete(requestId);
        hub.response(previous, this.response(previous, redirectResponse, timestamp));
        previous.end(REDIRECT_BODY);
      }
      // CORS preflights are the browser's own, and Playwright reports no `data:` request on Chromium.
      if (!hub.active || initiator.type === 'preflight' || /^data:/i.test(request.url) || isLeftOut()) return;
      let end!: Hop['end'];
      const ended = new Promise<Session | string>((resolve) => { end = resolve; });
      const hop: Hop = { requestId, session, startTimestamp: timestamp, announcedMs: Date.now(), bodyBytes: 0, ended, end };
      hops.set(requestId, hop);
      hub.request(hop, { request: requestView(request), resourceType: (type ?? 'Other').toLowerCase(), startedAt: new Date(wallTime * 1000).toISOString() });
    });
    session.on('Network.responseReceived', ({ requestId, response, timestamp }) => {
      const hop = hops.get(requestId);
      if (hop !== undefined) hub.response(hop, this.response(hop, response, timestamp));
    });
    session.on('Network.dataReceived', ({ requestId, dataLength }) => {
      const hop = hops.get(requestId);
      if (hop !== undefined) hop.bodyBytes += dataLength;
    });
    session.on('Network.loadingFinished', ({ requestId }) => forget(requestId)?.end(session));
    session.on('Network.loadingFailed', ({ requestId, errorText, timestamp }) => {
      const hop = forget(requestId);
      if (hop === undefined) return;
      const failure = errorText || 'failed';
      hop.end(failure);
      hub.failed(hop, failure, elapsedMs(hop, timestamp));
    });
    session.onDetach(() => {
      // A closed tab or frame never finishes what it had in flight, and Chromium reports nothing more for it.
      for (const [requestId, hop] of Array.from(hops)) {
        if (hop.session !== session) continue;
        hops.delete(requestId);
        hop.end('the tab closed before the response body finished');
        // Ignored by an entry that already has its response.
        hub.failed(hop, 'the tab closed before the response arrived', Math.max(0, Date.now() - hop.announcedMs));
      }
    });
  }

  /** The response of one hop as the trackers read it, its body from Chromium's network buffer. */
  private response(hop: Hop, response: Protocol.Network.Response, timestamp: number): TrackedResponseSource {
    // Not shared between the eager capture and a later read: bytes the tracker's budget refused must not stay reachable.
    const read = (): Promise<Buffer> => readBody(hop);
    return {
      url: response.url,
      status: response.status,
      statusText: response.statusText,
      headers: lowercaseNames(response.headers),
      durationMs: elapsedMs(hop, timestamp),
      capture: async (maxBytes, deadlineMs) => {
        const ended = await raceTimeout(hop.ended, deadlineMs);
        if (ended === undefined) return {};
        if (typeof ended === 'string') return { failure: ended };
        // Measured as it arrived, so a body past the cap is never pulled over the protocol.
        if (hop.bodyBytes > maxBytes) return {};
        const bytes = await raceTimeout(read(), deadlineMs);
        return bytes === undefined || bytes.byteLength > maxBytes ? {} : { bytes };
      },
      read,
    };
  }
}
