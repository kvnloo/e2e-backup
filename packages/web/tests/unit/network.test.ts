/**
 * Deterministic unit tests for the shared network trace: `installNetworkTrace`
 * over a fake Playwright `BrowserContext` covers single-terminal-outcome
 * publication across late transfer resets, tab-close body-read rejections,
 * and bounded `flush()`; `feedTrackedRequests` covers that a refused body
 * capture is not retained; `CdpNetworkTrace` over fake CDP sessions covers what
 * the CDP adapter adds: requests that change sessions, protocol body reads
 * that reject, left-out tabs, and sessions that detach mid-transfer.
 */

import { EventEmitter } from 'node:events';
import type { BrowserContext, Request, Response } from 'playwright-core';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@e2e-dev/core/engine';
import type { Session } from '../../src/chromium/cdp/connection.ts';
import { CdpNetworkTrace } from '../../src/chromium/network-trace.ts';
import { feedTrackedRequests, installNetworkTrace } from '../../src/network.ts';
import { RequestTrackerHub, type TrackedResponseSource } from '../../src/request-tracker.ts';
import { BackgroundHandlers } from '../../src/support.ts';

interface FakeRequestOptions {
  readonly method?: string;
  readonly url: string;
  readonly resourceType?: string;
  readonly failureText?: string | null;
  readonly startTime?: number;
  readonly responseStart?: number;
  readonly responseEnd?: number;
  readonly responseBodySize?: number;
}

function fakeRequest(options: FakeRequestOptions): Request & { setFailure(text: string | null): void; setResponseEnd(ms: number): void } {
  let failureText: string | null = options.failureText ?? null;
  let responseEnd = options.responseEnd ?? -1;
  const startTime = options.startTime ?? Date.now();
  const responseStart = options.responseStart ?? 5;
  const request = {
    method: () => options.method ?? 'GET',
    url: () => options.url,
    resourceType: () => options.resourceType ?? 'fetch',
    failure: () => (failureText === null ? null : { errorText: failureText }),
    timing: () => ({
      startTime,
      domainLookupStart: -1,
      domainLookupEnd: -1,
      connectStart: -1,
      secureConnectionStart: -1,
      connectEnd: -1,
      requestStart: 0,
      responseStart,
      responseEnd,
    }),
    sizes: async () => ({
      requestBodySize: 0,
      requestHeadersSize: 0,
      responseBodySize: options.responseBodySize ?? 0,
      responseHeadersSize: 0,
    }),
    setFailure(text: string | null) {
      failureText = text;
    },
    setResponseEnd(ms: number) {
      responseEnd = ms;
    },
  };
  return request as unknown as Request & { setFailure(text: string | null): void; setResponseEnd(ms: number): void };
}

function fakeResponse(
  request: Request,
  options: {
    readonly status: number;
    readonly statusText?: string;
    readonly headers?: Record<string, string>;
    readonly body?: () => Promise<Buffer>;
  },
): Response {
  const response = {
    status: () => options.status,
    statusText: () => options.statusText ?? '',
    url: () => request.url(),
    request: () => request,
    headers: () => options.headers ?? {},
    body: () => options.body?.() ?? Promise.resolve(Buffer.alloc(0)),
  };
  return response as unknown as Response;
}

describe('installNetworkTrace', () => {
  it('emits exactly one failed event when a traced 2xx transfer resets more than 250 ms after headers', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });

    const req = fakeRequest({ url: 'https://app.test/api/late-reset', responseStart: 12 });
    const res = fakeResponse(req, { status: 200, headers: { 'content-type': 'application/json', 'content-length': '500' } });
    emitter.emit('response', res);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(events).toEqual([]);

    req.setFailure('net::ERR_CONNECTION_RESET');
    req.setResponseEnd(310);
    emitter.emit('requestfailed', req);
    await handle.flush(new AbortController().signal);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'network',
      method: 'GET',
      url: 'https://app.test/api/late-reset',
      status: 200,
      error: 'net::ERR_CONNECTION_RESET',
      durationMs: 310,
    });
  });

  it('emits the status event without fabricating an error when body reading rejects on target close and request.failure() is null', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });

    const req = fakeRequest({ url: 'https://app.test/api/closing-tab', responseStart: 8, responseEnd: 15 });
    const res = fakeResponse(req, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '20' },
      body: () => Promise.reject(new Error('Target page, context or browser has been closed')),
    });
    emitter.emit('response', res);
    emitter.emit('requestfinished', req);
    await handle.flush(new AbortController().signal);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'network',
      method: 'GET',
      url: 'https://app.test/api/closing-tab',
      status: 500,
      contentType: 'application/json',
      responseBytes: 20,
      durationMs: 15,
    });
    expect(events[0]!.error).toBeUndefined();
    expect(events[0]!.responseBody).toBeUndefined();
  });

  it('keeps flush bounded and stops admitting new body reads while draining', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });

    let bodyReadCalls = 0;
    const req1 = fakeRequest({ url: 'https://app.test/api/in-flight', responseEnd: 10 });
    const res1 = fakeResponse(req1, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '15' },
      body: () => new Promise<Buffer>((resolve) => {
        bodyReadCalls += 1;
        setTimeout(() => resolve(Buffer.from('{"err":"busy"}')), 60);
      }),
    });
    emitter.emit('response', res1);
    emitter.emit('requestfinished', req1);

    const flushing = handle.flush(new AbortController().signal);
    const req2 = fakeRequest({ url: 'https://app.test/api/during-flush', responseEnd: 5 });
    const res2 = fakeResponse(req2, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '12' },
      body: () => {
        bodyReadCalls += 1;
        return Promise.resolve(Buffer.from('{"ok":false}'));
      },
    });
    emitter.emit('response', res2);
    emitter.emit('requestfinished', req2);

    const started = Date.now();
    await flushing;
    expect(Date.now() - started).toBeLessThan(500);
    expect(bodyReadCalls).toBe(1);
    expect(events[0]).toMatchObject({ url: 'https://app.test/api/in-flight', status: 500, responseBody: '{"err":"busy"}' });
  });

  it('allows a non-cancellation transport failure after an early SSE or attachment header row, while ignoring cancellation', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });

    const sseReq = fakeRequest({ url: 'https://app.test/api/events', resourceType: 'eventsource', responseStart: 4 });
    const sseRes = fakeResponse(sseReq, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    emitter.emit('response', sseRes);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ url: 'https://app.test/api/events', status: 200 });

    sseReq.setFailure('net::ERR_INCOMPLETE_CHUNKED_ENCODING');
    sseReq.setResponseEnd(120);
    emitter.emit('requestfailed', sseReq);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ url: 'https://app.test/api/events', error: 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', durationMs: 120 });

    const dlReq = fakeRequest({ url: 'https://app.test/api/export.csv', resourceType: 'fetch', responseStart: 5 });
    const dlRes = fakeResponse(dlReq, { status: 200, headers: { 'content-disposition': 'attachment; filename="export.csv"' } });
    emitter.emit('response', dlRes);
    dlReq.setFailure('net::ERR_ABORTED');
    emitter.emit('requestfailed', dlReq);
    expect(events.filter((event) => event.url.endsWith('/export.csv'))).toEqual([
      expect.objectContaining({ status: 200 }),
    ]);
  });

  it('drains open held responses during flush() without duplicating a later requestfinished', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });

    const req = fakeRequest({ url: 'https://app.test/api/stalled-503', responseStart: 25 });
    const res = fakeResponse(req, { status: 503, headers: { 'content-type': 'application/json', 'content-length': '64' } });
    emitter.emit('response', res);
    expect(events).toEqual([]);

    // No in-flight body reads exist yet; flush() must still emit the held 503 status row.
    await handle.flush(new AbortController().signal);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      url: 'https://app.test/api/stalled-503',
      status: 503,
      contentType: 'application/json',
      responseBytes: 64,
      durationMs: 25,
    });
    expect(events[0]!.responseBody).toBeUndefined();

    // A later requestfinished on the same request must not duplicate the status row.
    emitter.emit('requestfinished', req);
    expect(events).toHaveLength(1);
  });

  it('preserves a queued attachment or stream status row when ERR_ABORTED fires while another body read is in flight', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });

    // Start an in-flight 500 body read so subsequent events queue behind it (`inFlight.size > 0`).
    let resolveBody!: (buf: Buffer) => void;
    const slowReq = fakeRequest({ url: 'https://app.test/api/slow', responseEnd: 10 });
    const slowRes = fakeResponse(slowReq, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '15' },
      body: () => new Promise<Buffer>((resolve) => {
        resolveBody = resolve;
      }),
    });
    emitter.emit('response', slowRes);
    emitter.emit('requestfinished', slowReq);

    // 503 attachment response arrives while `slowReq`'s body read is in flight, then synchronously aborts.
    const dlReq = fakeRequest({ url: 'https://app.test/api/failing-export.csv', resourceType: 'fetch', responseStart: 6 });
    const dlRes = fakeResponse(dlReq, {
      status: 503,
      headers: { 'content-disposition': 'attachment; filename="failing-export.csv"' },
    });
    emitter.emit('response', dlRes);
    dlReq.setFailure('net::ERR_ABORTED');
    emitter.emit('requestfailed', dlReq);

    // SSE stream response also arrives while in flight, then synchronously resets with a non-cancellation error.
    const sseReq = fakeRequest({ url: 'https://app.test/api/live', resourceType: 'eventsource', responseStart: 7 });
    const sseRes = fakeResponse(sseReq, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    emitter.emit('response', sseRes);
    sseReq.setFailure('net::ERR_INCOMPLETE_CHUNKED_ENCODING');
    sseReq.setResponseEnd(40);
    emitter.emit('requestfailed', sseReq);

    resolveBody(Buffer.from('{"err":"slow"}'));
    await handle.flush(new AbortController().signal);

    expect(events).toEqual([
      expect.objectContaining({ url: 'https://app.test/api/slow', status: 500, responseBody: '{"err":"slow"}' }),
      expect.objectContaining({ url: 'https://app.test/api/failing-export.csv', status: 503 }),
      expect.objectContaining({ url: 'https://app.test/api/live', status: 200 }),
      expect.objectContaining({ url: 'https://app.test/api/live', error: 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', durationMs: 40 }),
    ]);
    expect(events.some((event) => event.error === 'net::ERR_ABORTED')).toBe(false);
  });

  it('preserves HTTP status and statusText alongside a post-headers connection reset', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });

    const req = fakeRequest({ url: 'https://app.test/api/503-reset', responseStart: 10 });
    const res = fakeResponse(req, {
      status: 503,
      statusText: 'Service Unavailable',
      headers: { 'content-type': 'application/json', 'content-length': '42' },
    });
    emitter.emit('request', req);
    emitter.emit('response', res);
    req.setFailure('net::ERR_CONNECTION_RESET');
    req.setResponseEnd(55);
    emitter.emit('requestfailed', req);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      url: 'https://app.test/api/503-reset',
      status: 503,
      statusText: 'Service Unavailable',
      error: 'net::ERR_CONNECTION_RESET',
      contentType: 'application/json',
      responseBytes: 42,
      durationMs: 55,
    });
  });

  it('times a Firefox failure from the request start, not from the header time Playwright reports as its end', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });

    const req = fakeRequest({ url: 'https://app.test/api/stream', responseStart: 10, responseEnd: 10 });
    emitter.emit('request', req);
    emitter.emit('response', fakeResponse(req, { status: 200, headers: { 'content-type': 'application/json' } }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    req.setFailure('NS_ERROR_NET_RESET');
    emitter.emit('requestfailed', req);

    expect(events).toEqual([expect.objectContaining({ url: 'https://app.test/api/stream', status: 200, error: 'NS_ERROR_NET_RESET' })]);
    expect(events[0]!.durationMs).toBeGreaterThanOrEqual(70);
  });

  it('reads only http(s) bodies, decoding Firefox raw bytes with the declared charset and WebKit text as UTF-8', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });
    const read: string[] = [];
    const serve = (url: string, contentType: string, body: Buffer) => {
      const req = fakeRequest({ url });
      emitter.emit('response', fakeResponse(req, {
        status: 500,
        headers: { 'content-type': contentType, 'content-length': String(body.byteLength) },
        body: async () => {
          read.push(url);
          return body;
        },
      }));
      emitter.emit('requestfinished', req);
    };

    serve('file:///Users/me/secret.json', 'application/json', Buffer.from('{"secret":"do-not-read"}'));
    serve('https://app.test/api/legacy', 'text/plain; charset=ISO-8859-1', Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    await handle.flush(new AbortController().signal);

    expect(read).toEqual(['https://app.test/api/legacy']);
    expect(events).toEqual([
      expect.objectContaining({ url: 'file:///Users/me/secret.json', status: 500 }),
      expect.objectContaining({ url: 'https://app.test/api/legacy', status: 500, responseBody: 'café' }),
    ]);
    expect(events[0]!.responseBody).toBeUndefined();

    // WebKit decodes a text body itself and Playwright hands it back as UTF-8.
    const webkit = new EventEmitter();
    const webkitEvents: Extract<EngineEvent, { type: 'network' }>[] = [];
    const webkitHandle = installNetworkTrace(webkit as unknown as BrowserContext, (event) => {
      if (event.type === 'network') webkitEvents.push(event);
    }, { traced: true, browserName: 'webkit' });
    const req = fakeRequest({ url: 'https://app.test/api/legacy', responseBodySize: 4 });
    webkit.emit('response', fakeResponse(req, { status: 500, headers: { 'content-type': 'text/plain; charset=ISO-8859-1' }, body: async () => Buffer.from('café') }));
    webkit.emit('requestfinished', req);
    await webkitHandle.flush(new AbortController().signal);
    expect(webkitEvents).toEqual([expect.objectContaining({ url: 'https://app.test/api/legacy', responseBody: 'café', responseBytes: 4 })]);
  });

  it('never reads 2xx bodies, skips compressed 5xx bodies, and holds concurrency slots until timed-out IPC reads settle', async () => {
    const emitter = new EventEmitter();
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const handle = installNetworkTrace(emitter as unknown as BrowserContext, (event) => {
      if (event.type === 'network') events.push(event);
    }, { traced: true, browserName: 'firefox' });

    // 2xx JSON response must never invoke `response.body()`.
    let okBodyReads = 0;
    const okReq = fakeRequest({ url: 'https://app.test/api/session', responseEnd: 8 });
    const okRes = fakeResponse(okReq, {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': '36' },
      body: () => {
        okBodyReads += 1;
        return Promise.resolve(Buffer.from('{"accessToken":"unregistered-jwt"}'));
      },
    });
    emitter.emit('response', okRes);
    emitter.emit('requestfinished', okReq);
    expect(okBodyReads).toBe(0);
    expect(events[0]).toMatchObject({ url: 'https://app.test/api/session', status: 200, responseBytes: 36 });
    expect(events[0]!.responseBody).toBeUndefined();

    // Compressed 500 response must never invoke `response.body()`.
    let gzipBodyReads = 0;
    const gzipReq = fakeRequest({ url: 'https://app.test/api/gzip', responseEnd: 12 });
    const gzipRes = fakeResponse(gzipReq, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '29' },
      body: () => {
        gzipBodyReads += 1;
        return Promise.resolve(Buffer.from('{"huge":true}'));
      },
    });
    emitter.emit('response', gzipRes);
    emitter.emit('requestfinished', gzipReq);
    expect(gzipBodyReads).toBe(0);
    expect(events[1]).toMatchObject({ url: 'https://app.test/api/gzip', status: 500, responseBytes: 29 });
    expect(events[1]!.responseBody).toBeUndefined();

    // 8 hanging 500 body reads: emit metadata at the 250 ms timeout, but keep all 8 slots held until their IPC promises settle.
    const resolvers: ((buf: Buffer) => void)[] = [];
    let bodyReadsStarted = 0;
    for (let index = 0; index < 8; index += 1) {
      const req = fakeRequest({ url: `https://app.test/api/concurrent/${index}`, responseEnd: 5 });
      const res = fakeResponse(req, {
        status: 500,
        headers: { 'content-type': 'application/json', 'content-length': '15' },
        body: () => new Promise<Buffer>((resolve) => {
          bodyReadsStarted += 1;
          resolvers.push(resolve);
        }),
      });
      emitter.emit('response', res);
      emitter.emit('requestfinished', req);
    }
    expect(bodyReadsStarted).toBe(8);
    // Wait past BODY_READ_TIMEOUT_MS (250 ms): all 8 emit metadata without bodies, yet IPC promises are still unsettled.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const timedOut = events.filter((event) => event.url.includes('/api/concurrent/'));
    expect(timedOut).toHaveLength(8);
    expect(timedOut.every((event) => event.responseBody === undefined)).toBe(true);

    // A 9th 500 response while those 8 IPC reads are still pending must NOT start a body read.
    const ninthReq = fakeRequest({ url: 'https://app.test/api/ninth', responseEnd: 5 });
    const ninthRes = fakeResponse(ninthReq, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '15' },
      body: () => {
        bodyReadsStarted += 1;
        return Promise.resolve(Buffer.from('{"err":"ninth"}'));
      },
    });
    emitter.emit('response', ninthRes);
    emitter.emit('requestfinished', ninthReq);
    expect(bodyReadsStarted).toBe(8);
    expect(events.find((event) => event.url.endsWith('/api/ninth'))?.responseBody).toBeUndefined();

    // Once one hanging IPC read settles, a slot frees up and a 10th 500 response can read its body.
    resolvers[0]!(Buffer.from('{"late":true}'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const tenthReq = fakeRequest({ url: 'https://app.test/api/tenth', responseEnd: 5 });
    const tenthRes = fakeResponse(tenthReq, {
      status: 500,
      headers: { 'content-type': 'application/json', 'content-length': '15' },
      body: () => {
        bodyReadsStarted += 1;
        return Promise.resolve(Buffer.from('{"err":"tenth"}'));
      },
    });
    emitter.emit('response', tenthRes);
    emitter.emit('requestfinished', tenthReq);
    await handle.flush(new AbortController().signal);
    expect(bodyReadsStarted).toBe(9);
    expect(events.find((event) => event.url.endsWith('/api/tenth'))?.responseBody).toBe('{"err":"tenth"}');

    // Clean up remaining pending promises.
    for (const resolve of resolvers.slice(1)) resolve(Buffer.alloc(0));
  });
});

describe('feedTrackedRequests', () => {
  it('lets a body capture refused for its size be collected while the transfer never fails', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const emitter = new EventEmitter();
    const hub = new RequestTrackerHub(new BackgroundHandlers());
    const sources: TrackedResponseSource[] = [];
    hub.register({ onRequest: () => undefined, onResponse: (_key, source) => sources.push(source), onRequestFailed: () => undefined, onDispose: () => undefined });
    feedTrackedRequests(emitter as unknown as BrowserContext, hub, () => false);

    let body: WeakRef<Buffer> | undefined;
    const req = fakeRequest({ url: 'https://app.test/api/large' });
    emitter.emit('response', fakeResponse(req, {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': '4096' },
      body: async () => {
        const bytes = Buffer.alloc(4096, 0x78);
        body = new WeakRef(bytes);
        return bytes;
      },
    }));

    // The source stays reachable, as a tracked entry keeps it; the bytes it refused must not.
    await expect(sources[0]!.capture(1024, Date.now() + 1_000)).resolves.toEqual({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    expect(body?.deref()).toBeUndefined();
  });
});

/** A CDP session that delivers the events a test emits and answers `Network.getResponseBody` with `body`. */
function fakeSession(body: (requestId: string) => Promise<{ body: string; base64Encoded: boolean }>) {
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  const detachHandlers = new Set<() => void>();
  const reads: string[] = [];
  const session = {
    on(event: string, handler: (params: unknown) => void) {
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set);
      set.add(handler);
      return () => void set.delete(handler);
    },
    onDetach(handler: () => void) {
      detachHandlers.add(handler);
      return () => void detachHandlers.delete(handler);
    },
    send(method: string, params: { requestId: string }) {
      if (method !== 'Network.getResponseBody') return Promise.reject(new Error(`unexpected ${method}`));
      reads.push(params.requestId);
      return body(params.requestId);
    },
  };
  return {
    session: session as unknown as Session,
    reads,
    emit(event: string, params: unknown) {
      for (const handler of listeners.get(event) ?? []) handler(params);
    },
    detach() {
      for (const handler of detachHandlers) handler();
    },
  };
}

const sent = (requestId: string, url: string, timestamp: number, extra: Record<string, unknown> = {}) => ({
  requestId, request: { url, method: 'GET', headers: {} }, type: 'Fetch', timestamp, wallTime: timestamp, initiator: { type: 'script' }, ...extra,
});
const received = (requestId: string, url: string, status: number, headers: Record<string, string>, timestamp: number) => ({
  requestId, type: 'Fetch', timestamp, response: { url, status, statusText: '', headers },
});

describe('CdpNetworkTrace', () => {
  it('reads a body from the session that finished the request, falls back to the one that started it, and degrades to metadata when both reject', async () => {
    const trace = new CdpNetworkTrace({ traced: true });
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const report = (event: EngineEvent) => {
      if (event.type === 'network') events.push(event);
    };
    const parent = fakeSession(async (requestId) => {
      if (requestId === 'gone') throw new Error('No resource with given identifier found');
      return { body: Buffer.from('{"error":"parent"}').toString('base64'), base64Encoded: true };
    });
    const child = fakeSession(() => Promise.reject(new Error('session detached')));
    trace.watch(parent.session, report, () => false);
    trace.watch(child.session, report, () => false);

    // An out-of-process frame's document starts in its parent's session and finishes in its own; both announce it.
    parent.emit('Network.requestWillBeSent', sent('moved', 'https://app.test/frame', 1, { type: 'Document' }));
    child.emit('Network.requestWillBeSent', sent('moved', 'https://app.test/frame', 1.001, { type: 'Document' }));
    parent.emit('Network.responseReceived', { ...received('moved', 'https://app.test/frame', 502, { 'Content-Type': 'application/json' }, 1.02), type: 'Document' });
    child.emit('Network.dataReceived', { requestId: 'moved', dataLength: 18, encodedDataLength: 18, timestamp: 1.03 });
    child.emit('Network.loadingFinished', { requestId: 'moved', timestamp: 1.04, encodedDataLength: 18 });

    // Evicted, or its tab closed: every read rejects.
    parent.emit('Network.requestWillBeSent', sent('gone', 'https://app.test/api/gone', 2));
    parent.emit('Network.responseReceived', received('gone', 'https://app.test/api/gone', 500, { 'content-type': 'text/plain', 'content-length': '5' }, 2.01));
    parent.emit('Network.loadingFinished', { requestId: 'gone', timestamp: 2.02, encodedDataLength: 5 });
    await trace.flush(new AbortController().signal);

    expect(child.reads).toEqual(['moved']);
    expect(parent.reads.toSorted()).toEqual(['gone', 'moved']);
    expect(events).toEqual([
      expect.objectContaining({ url: 'https://app.test/frame', status: 502, resourceType: 'document', contentType: 'application/json', responseBody: '{"error":"parent"}', responseBytes: 18, durationMs: 40 }),
      expect.objectContaining({ url: 'https://app.test/api/gone', status: 500, contentType: 'text/plain', responseBytes: 5, durationMs: 20 }),
    ]);
    expect(events[1]!.responseBody).toBeUndefined();
    expect(events[1]!.error).toBeUndefined();
  });

  it('never reads a body that received more than the cap, whatever Content-Length declared', async () => {
    const trace = new CdpNetworkTrace({ traced: true });
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const tab = fakeSession(async () => ({ body: 'x'.repeat(71_000), base64Encoded: false }));
    trace.watch(tab.session, (event) => {
      if (event.type === 'network') events.push(event);
    }, () => false);

    tab.emit('Network.requestWillBeSent', sent('big', 'https://app.test/api/big', 1));
    tab.emit('Network.responseReceived', received('big', 'https://app.test/api/big', 500, { 'content-type': 'text/plain', 'content-length': '4' }, 1.01));
    tab.emit('Network.dataReceived', { requestId: 'big', dataLength: 71_000, encodedDataLength: 71_000, timestamp: 1.02 });
    tab.emit('Network.loadingFinished', { requestId: 'big', timestamp: 1.03, encodedDataLength: 71_000 });
    await trace.flush(new AbortController().signal);

    expect(tab.reads).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ url: 'https://app.test/api/big', status: 500, responseBytes: 71_000 })]);
    expect(events[0]!.responseBody).toBeUndefined();
  });

  it('never tracks a left-out tab and reports a held response once when its session detaches mid-transfer', async () => {
    const trace = new CdpNetworkTrace({ traced: true });
    const events: Extract<EngineEvent, { type: 'network' }>[] = [];
    const report = (event: EngineEvent) => {
      if (event.type === 'network') events.push(event);
    };
    const foreign = fakeSession(async () => ({ body: 'secret', base64Encoded: false }));
    const own = fakeSession(async () => ({ body: 'unused', base64Encoded: false }));
    trace.watch(foreign.session, report, () => true);
    trace.watch(own.session, report, () => false);

    foreign.emit('Network.requestWillBeSent', sent('f', 'https://other.test/api', 1));
    foreign.emit('Network.responseReceived', received('f', 'https://other.test/api', 500, { 'content-type': 'text/plain' }, 1.01));
    foreign.emit('Network.dataReceived', { requestId: 'f', dataLength: 6, encodedDataLength: 6, timestamp: 1.02 });
    foreign.emit('Network.loadingFinished', { requestId: 'f', timestamp: 1.02, encodedDataLength: 6 });

    own.emit('Network.requestWillBeSent', sent('open', 'https://app.test/api/stream', 2));
    own.emit('Network.responseReceived', received('open', 'https://app.test/api/stream', 503, { 'content-type': 'application/json', 'content-length': '50' }, 2.05));
    own.detach();
    // The session is gone: a late event for the request and the step's flush add nothing.
    own.emit('Network.loadingFinished', { requestId: 'open', timestamp: 3, encodedDataLength: 50 });
    await trace.flush(new AbortController().signal);

    expect(foreign.reads).toEqual([]);
    expect(own.reads).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ url: 'https://app.test/api/stream', status: 503, responseBytes: 50, durationMs: 50 })]);
    expect(events[0]!.responseBody).toBeUndefined();
  });
});
