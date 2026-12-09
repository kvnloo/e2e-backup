/**
 * The engine protocol's lifecycle edges: a client that vanishes, signals the
 * server holds only while requests run, `flush` draining what the handle
 * reported, an open bounded by its signal, and a revocable reuse permission.
 */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectEngine,
  defineEngine,
  describeEngine,
  serveEngine,
  type EngineCall,
  type EngineDisposable,
  type EngineEvent,
  type EngineHandle,
  type EngineSpec,
  type EngineStartOptions,
  type EngineTransport,
  type JsonValue,
  type RemoteHandle,
} from '@e2e-dev/core/lib/engine/index';

const VIEWPORT = { width: 1280, height: 720 };
const ROOT = { ref: { id: 'root', revision: '' }, role: 'root' };

const call = (signal: AbortSignal = new AbortController().signal): EngineCall => ({ signal, timeoutMs: 1000, origin: 'test' });
const disposal = () => ({ signal: new AbortController().signal });
const startOptions = (): EngineStartOptions<JsonValue> => ({
  app: { declared: {} },
  projectRoot: process.cwd(),
  headed: false,
  signal: new AbortController().signal,
  onNotice: () => {},
});

type Spec = EngineSpec<EngineDisposable, JsonValue, string, {}>;

const toy = (extra: Partial<Spec>): Spec => ({
  name: 'toy',
  version: '1.0.0',
  spiVersion: 2,
  platform: 'toy',
  start: async () => ({ open: async () => ({ dispose: async () => {} }), dispose: async () => {} }),
  observe: async () => ({ root: ROOT, viewport: VIEWPORT }),
  ...extra,
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A loopback transport whose connections the test can cut without the client's `shutdown`, as a client process that died would. */
function droppable(engine: EngineHandle) {
  const servers: { readonly closed: Promise<void>; drop(): void }[] = [];
  const transport: EngineTransport = {
    label: 'droppable',
    async open() {
      const toServer = new PassThrough();
      const toClient = new PassThrough();
      const drop = (): void => {
        toServer.end();
        toClient.end();
      };
      servers.push({ closed: serveEngine(engine, { input: toServer, output: toClient }), drop });
      return { input: toClient, output: toServer, close: async () => drop() };
    },
  };
  const remote = connectEngine({ manifest: describeEngine(engine), transport }) as EngineHandle<RemoteHandle, JsonValue>;
  return { remote, servers };
}

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('engine protocol lifecycle', () => {
  it('disposes every handle, then the worker, when the client vanishes, and closes only after', async () => {
    const events: string[] = [];
    const engine = defineEngine(toy({
      start: async () => ({
        open: async () => ({ dispose: async () => void events.push('handle') }),
        dispose: async () => void events.push('worker'),
      }),
    }));
    const { remote, servers } = droppable(engine);
    const worker = await remote.start(startOptions());
    await worker.open({ signal: new AbortController().signal });
    await worker.open({ signal: new AbortController().signal });
    const [server] = servers;
    server!.drop();
    await server!.closed;
    expect(events).toEqual(['handle', 'handle', 'worker']);
  });

  it('disposes a prepared run when its client vanishes', async () => {
    const events: string[] = [];
    const engine = defineEngine(toy({ prepare: async () => ({ dispose: async () => void events.push('prepared') }) }));
    const { remote, servers } = droppable(engine);
    await remote.prepare!({ runId: 'r', targetName: 't', app: { declared: {} }, projectRoot: process.cwd(), headed: false, maxWorkers: 1, signal: new AbortController().signal, onNotice: () => {} });
    servers[0]!.drop();
    await servers[0]!.closed;
    expect(events).toEqual(['prepared']);
  });

  it('disposes a handle whose open finishes after the client vanished, under a cleanup deadline of its own', async () => {
    const events: string[] = [];
    const release = deferred();
    const entered = deferred();
    const engine = defineEngine(toy({
      start: async () => ({
        open: async () => {
          entered.resolve();
          // Ignores its aborted signal, as a slow engine might.
          await release.promise;
          return { dispose: async ({ signal }) => void events.push(signal.aborted ? 'late handle, signal aborted' : 'late handle') };
        },
        dispose: async () => void events.push('worker'),
      }),
    }));
    const { remote, servers } = droppable(engine);
    const worker = await remote.start(startOptions());
    const opening = worker.open({ signal: new AbortController().signal }).catch((error: unknown) => error);
    await entered.promise;
    servers[0]!.drop();
    setTimeout(() => release.resolve(), 50);
    await servers[0]!.closed;
    // The worker is disposed at once, never held back by the open still running; the late handle follows.
    expect(events).toEqual(['worker', 'late handle']);
    expect(await opening).toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('disposes a handle whose open finishes after the client disposed its worker, and fails the open', async () => {
    const events: string[] = [];
    const release = deferred();
    const entered = deferred();
    const engine = defineEngine(toy({
      start: async () => ({
        open: async () => {
          entered.resolve();
          await release.promise;
          return { dispose: async () => void events.push('late handle') };
        },
        dispose: async () => void events.push('worker'),
      }),
    }));
    const { remote } = droppable(engine);
    const worker = await remote.start(startOptions());
    const opening = worker.open({ signal: new AbortController().signal }).catch((error: unknown) => error);
    await entered.promise;
    await worker.dispose(disposal());
    release.resolve();
    // The client ends the worker's connection with its dispose, so the open fails on the client either way.
    expect(await opening).toBeInstanceOf(Error);
    // The server never keeps a handle no worker/dispose will reach.
    await expect.poll(() => events).toEqual(['worker', 'late handle']);
  });

  it('revokes a running dispose\'s reuse permission at once when the client vanishes, and keeps its cleanup signal', async () => {
    const entered = deferred();
    let options: { signal: AbortSignal; reuseSignal?: AbortSignal } | undefined;
    const engine = defineEngine(toy({
      start: async () => ({
        open: async () => ({ dispose: async () => {} }),
        dispose: async (given) => {
          options = given;
          entered.resolve();
          await new Promise((resolve) => given.reuseSignal?.addEventListener('abort', resolve, { once: true }));
        },
      }),
    }));
    const { remote, servers } = droppable(engine);
    const worker = await remote.start(startOptions());
    void worker.dispose({ signal: new AbortController().signal, reuseSignal: new AbortController().signal }).catch(() => undefined);
    await entered.promise;
    expect(options?.reuseSignal?.aborted).toBe(false);
    servers[0]!.drop();
    await expect.poll(() => options?.reuseSignal?.aborted, { timeout: 1_000 }).toBe(true);
    expect(options?.signal.aborted).toBe(false);
    await servers[0]!.closed;
  });

  it('disposes every worker and prepared run after a client vanishes, though a dispose throws at once', async () => {
    const events: string[] = [];
    const engine = defineEngine(toy({
      prepare: async () => ({ dispose: async () => void events.push('prepared') }),
      start: async () => ({
        open: async () => ({
          dispose: () => {
            throw new Error('a handle dispose that throws before it returns a promise');
          },
        }),
        dispose: () => {
          events.push('worker');
          throw new Error('a worker dispose that throws before it returns a promise');
        },
      }),
    }));
    const { remote, servers } = droppable(engine);
    await remote.prepare!({ runId: 'r', targetName: 't', app: { declared: {} }, projectRoot: process.cwd(), headed: false, maxWorkers: 1, signal: new AbortController().signal, onNotice: () => {} });
    const first = await remote.start(startOptions());
    const second = await remote.start(startOptions());
    await first.open({ signal: new AbortController().signal });
    await second.open({ signal: new AbortController().signal });
    // The prepared run and each worker may hold a connection of their own: every one vanishes.
    for (const server of servers) server.drop();
    await Promise.all(servers.map((server) => server.closed));
    expect(events.toSorted()).toEqual(['prepared', 'worker', 'worker']);
  });

  it('holds a lifecycle signal only while its requests run: one identity for requests at once, none for an abort after', async () => {
    const seen: AbortSignal[] = [];
    const both = deferred();
    const engine = defineEngine(toy({
      start: async () => ({
        open: async ({ signal }) => {
          seen.push(signal);
          if (seen.length === 2) both.resolve();
          await both.promise;
          return { dispose: async () => {} };
        },
        dispose: async () => {},
      }),
    }));
    const { remote } = droppable(engine);
    const worker = await remote.start(startOptions());
    const controller = new AbortController();
    await Promise.all([worker.open({ signal: controller.signal }), worker.open({ signal: controller.signal })]);
    expect(seen[1]).toBe(seen[0]);
    // Both opens settled: the server forgot the signal, so a later abort reaches nothing.
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen[0]!.aborted).toBe(false);
    await worker.dispose(disposal());
  });

  it('answers flush only once every download the handle reported reached the client\'s callback', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'e2e-flush-'));
    scratch.push(outside);
    let emit: ((event: EngineEvent) => void) | undefined;
    const engine = defineEngine(toy({
      start: async () => ({
        open: async ({ onEvent }) => {
          emit = onEvent;
          return { dispose: async () => {} };
        },
        dispose: async () => {},
      }),
      flush: async () => {},
    }));
    const { remote } = droppable(engine);
    const worker = await remote.start(startOptions());
    const events: EngineEvent[] = [];
    const handle = await worker.open({ signal: new AbortController().signal, onEvent: (event) => events.push(event) });
    for (let index = 0; index < 5; index += 1) {
      const file = path.join(outside, `report-${index}.csv`);
      writeFileSync(file, 'a,b');
      emit?.({ type: 'download', path: file });
    }
    await remote.flush!(handle, call());
    expect(events.map((event) => event.type)).toEqual(['download', 'download', 'download', 'download', 'download']);
    await worker.dispose(disposal());
  });

  it('notifies a handle\'s events in the order the engine reported them, though a download waits for its file to be staged', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'e2e-order-'));
    scratch.push(outside);
    let emit: ((event: EngineEvent) => void) | undefined;
    const engine = defineEngine(toy({
      start: async () => ({
        open: async ({ onEvent }) => {
          emit = onEvent;
          return { dispose: async () => {} };
        },
        dispose: async () => {},
      }),
      flush: async () => {},
    }));
    const { remote } = droppable(engine);
    const worker = await remote.start(startOptions());
    const events: EngineEvent[] = [];
    const handle = await worker.open({ signal: new AbortController().signal, onEvent: (event) => events.push(event) });
    emit?.({ type: 'console', level: 'info', text: 'before' });
    for (let index = 0; index < 3; index += 1) {
      const file = path.join(outside, `report-${index}.csv`);
      writeFileSync(file, 'a,b');
      emit?.({ type: 'download', path: file, suggestedFilename: `report-${index}.csv` });
      emit?.({ type: 'console', level: 'info', text: `after ${index}` });
    }
    await remote.flush!(handle, call());
    expect(events.map((event) => (event.type === 'download' ? event.suggestedFilename : event.type === 'console' ? event.text : event.type))).toEqual([
      'before',
      'report-0.csv',
      'after 0',
      'report-1.csv',
      'after 1',
      'report-2.csv',
      'after 2',
    ]);
    await worker.dispose(disposal());
  });

  it('disposes the handles a client left open on a worker before the worker, with the budget the client gave', async () => {
    const order: string[] = [];
    const budgets: (number | undefined)[] = [];
    const engine = defineEngine(toy({
      start: async () => ({
        open: async () => ({
          dispose: async ({ timeoutMs }) => {
            budgets.push(timeoutMs);
            await new Promise((resolve) => setTimeout(resolve, 40));
            order.push('handle');
          },
        }),
        dispose: async ({ timeoutMs }) => {
          budgets.push(timeoutMs);
          order.push('worker');
        },
      }),
    }));
    const { remote } = droppable(engine);
    const worker = await remote.start(startOptions());
    await worker.open({ signal: new AbortController().signal, onEvent: () => {} });
    await worker.open({ signal: new AbortController().signal, onEvent: () => {} });
    await worker.dispose({ signal: new AbortController().signal, timeoutMs: 5_000 });
    expect(order).toEqual(['handle', 'handle', 'worker']);
    expect(budgets[0]).toBe(5_000);
    expect(budgets[1]).toBe(5_000);
    expect(budgets[2]).toBeLessThan(5_000);
    expect(budgets[2]).toBeGreaterThan(0);
  });

  it('bounds worker/open by its signal, and disposes the handle a server still opens after', async () => {
    const events: string[] = [];
    const release = deferred();
    const entered = deferred();
    const engine = defineEngine(toy({
      start: async () => ({
        open: async () => {
          entered.resolve();
          await release.promise;
          return { dispose: async () => void events.push('handle disposed') };
        },
        dispose: async () => {},
      }),
    }));
    const { remote } = droppable(engine);
    const worker = await remote.start(startOptions());
    const controller = new AbortController();
    const opening = worker.open({ signal: controller.signal });
    await entered.promise;
    controller.abort();
    await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    release.resolve();
    await expect.poll(() => events).toEqual(['handle disposed']);
    await worker.dispose(disposal());
  });

  it('carries a reuse permission as a signal, so a revocation during the dispose reaches the engine', async () => {
    const events: string[] = [];
    const engine = defineEngine(toy({
      start: async () => ({
        open: async () => ({ dispose: async () => {} }),
        dispose: async ({ reuseSignal }) => {
          if (reuseSignal === undefined || reuseSignal.aborted) {
            events.push('final');
            return;
          }
          events.push('reusable');
          await new Promise((resolve) => reuseSignal.addEventListener('abort', resolve, { once: true }));
          events.push('revoked');
        },
      }),
    }));
    const { remote } = droppable(engine);
    const worker = await remote.start(startOptions());
    const reuse = new AbortController();
    const disposing = worker.dispose({ signal: new AbortController().signal, reuseSignal: reuse.signal });
    await expect.poll(() => events).toEqual(['reusable']);
    reuse.abort();
    await disposing;
    expect(events).toEqual(['reusable', 'revoked']);
  });

  it('disposes what is open at once when the client vanishes, while an open stalls past it', async () => {
    const events: string[] = [];
    const entered = deferred();
    const release = deferred();
    let opens = 0;
    const engine = defineEngine(toy({
      start: async () => ({
        open: async () => {
          opens += 1;
          if (opens === 2) {
            entered.resolve();
            // Ignores its aborted signal, as a wedged engine might.
            await release.promise;
          }
          const label = `handle ${opens}`;
          return { dispose: async () => void events.push(label) };
        },
        dispose: async () => void events.push('worker'),
      }),
    }));
    const { remote, servers } = droppable(engine);
    const worker = await remote.start(startOptions());
    await worker.open({ signal: new AbortController().signal });
    const stalled = worker.open({ signal: new AbortController().signal }).catch((error: unknown) => error);
    await entered.promise;
    let closed = false;
    void servers[0]!.closed.then(() => (closed = true));
    servers[0]!.drop();
    await expect.poll(() => events, { timeout: 1_000 }).toEqual(['handle 1', 'worker']);
    // The cleanup still waits for the stalled open, so what it opens late is disposed before the server closes.
    expect(closed).toBe(false);
    release.resolve();
    await servers[0]!.closed;
    expect(events).toEqual(['handle 1', 'worker', 'handle 2']);
    await stalled;
  });

  it('leaves a dispose the client started running on its own signal when the client vanishes, and waits for it', async () => {
    const events: string[] = [];
    const entered = deferred();
    const release = deferred();
    let disposeSignal: AbortSignal | undefined;
    const engine = defineEngine(toy({
      start: async () => ({
        open: async () => ({
          dispose: async ({ signal }) => {
            disposeSignal = signal;
            entered.resolve();
            await release.promise;
            events.push(signal.aborted ? 'handle, signal aborted' : 'handle');
          },
        }),
        dispose: async () => void events.push('worker'),
      }),
    }));
    const { remote, servers } = droppable(engine);
    const worker = await remote.start(startOptions());
    const handle = await worker.open({ signal: new AbortController().signal });
    void handle.dispose(disposal()).catch(() => undefined);
    await entered.promise;
    let closed = false;
    void servers[0]!.closed.then(() => (closed = true));
    servers[0]!.drop();
    await expect.poll(() => events).toEqual(['worker']);
    expect(disposeSignal?.aborted).toBe(false);
    expect(closed).toBe(false);
    release.resolve();
    await servers[0]!.closed;
    expect(events).toEqual(['worker', 'handle']);
  });

  it('bounds lifecycle/start by its signal: a start that never answers closes the connection and removes the staging directory at once', async () => {
    // `tmpdir()` reads TMPDIR on each call, so the staging directory lands in one this test owns.
    const staging = mkdtempSync(path.join(tmpdir(), 'e2e-start-'));
    scratch.push(staging);
    vi.stubEnv('TMPDIR', staging);
    const entered = deferred();
    const engine = defineEngine(toy({
      start: async ({ signal }) => {
        entered.resolve();
        // Ignores its signal, as a hung engine would.
        await new Promise(() => {});
        throw signal.reason;
      },
    }));
    const { remote, servers } = droppable(engine);
    const controller = new AbortController();
    try {
      const starting = remote.start({ ...startOptions(), signal: controller.signal });
      await entered.promise;
      expect(readdirSync(staging)).toHaveLength(1);
      controller.abort();
      await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(readdirSync(staging)).toEqual([]);
      // The connection is closed with it, not left to the start that never ends.
      await servers[0]!.closed;
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('delivers a download an engine without flush reported during the last operation before the handle dispose resolves', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'e2e-dispose-'));
    scratch.push(outside);
    let emit: ((event: EngineEvent) => void) | undefined;
    const engine = defineEngine(toy({
      start: async () => ({
        open: async ({ onEvent }) => {
          emit = onEvent;
          return { dispose: async () => {} };
        },
        dispose: async () => {},
      }),
      observe: async () => {
        for (let index = 0; index < 3; index += 1) {
          const file = path.join(outside, `report-${index}.csv`);
          writeFileSync(file, 'a,b');
          emit?.({ type: 'download', path: file, suggestedFilename: `report-${index}.csv` });
        }
        return { root: ROOT, viewport: VIEWPORT };
      },
    }));
    const { remote } = droppable(engine);
    expect(remote.flush).toBeUndefined();
    const worker = await remote.start(startOptions());
    const delivered: string[] = [];
    const handle = await worker.open({
      signal: new AbortController().signal,
      onEvent: (event) => delivered.push(event.type === 'download' ? event.suggestedFilename ?? '' : event.type),
    });
    await remote.observe!(handle, {}, call());
    await handle.dispose(disposal());
    expect(delivered).toEqual(['report-0.csv', 'report-1.csv', 'report-2.csv']);
    await expect(remote.observe!(handle, {}, call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await worker.dispose(disposal());
  });

  it('delivers every download and failure the handle reported before a flush that fails', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'e2e-flush-'));
    scratch.push(outside);
    let emit: ((event: EngineEvent) => void) | undefined;
    let fail: ((error: unknown) => void) | undefined;
    const engine = defineEngine(toy({
      start: async () => ({
        open: async ({ onEvent, onError }) => {
          emit = onEvent;
          fail = onError;
          return { dispose: async () => {} };
        },
        dispose: async () => {},
      }),
      flush: async () => {
        throw new Error('flush failed');
      },
    }));
    const { remote } = droppable(engine);
    const worker = await remote.start(startOptions());
    const delivered: string[] = [];
    const handle = await worker.open({
      signal: new AbortController().signal,
      onEvent: (event) => delivered.push(event.type),
      onError: () => delivered.push('error'),
    });
    const file = path.join(outside, 'report.csv');
    writeFileSync(file, 'a,b');
    emit?.({ type: 'download', path: file });
    fail?.(new Error('page crashed'));
    await expect(remote.flush!(handle, call())).rejects.toThrow('flush failed');
    // The two cross in either order (a download is staged first); both reach the client before the flush fails.
    expect(delivered.toSorted()).toEqual(['download', 'error']);
    await worker.dispose(disposal());
  });

  it.each([
    ['a hole', () => {
      const workers: unknown[] = [{ id: 'a' }];
      workers.length = 2;
      return workers;
    }],
    ['undefined', () => [{ id: 'a' }, undefined]],
    ['NaN', () => [{ id: Number.NaN }]],
    ['Infinity', () => [Number.POSITIVE_INFINITY]],
    ['a BigInt', () => [{ id: 1n }]],
    ['a class instance', () => [new Date(0)]],
  ])('refuses prepare workers holding %s before serializing them, and disposes what it provisioned', async (_label, workers) => {
    const events: string[] = [];
    const engine = defineEngine(toy({ prepare: async () => ({ workers: workers() as JsonValue[], dispose: async () => void events.push('prepared') }) }));
    const { remote } = droppable(engine);
    await expect(
      remote.prepare!({ runId: 'r', targetName: 't', app: { declared: {} }, projectRoot: process.cwd(), headed: false, maxWorkers: 2, signal: new AbortController().signal, onNotice: () => {} }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('prepare() worker entry') });
    expect(events).toEqual(['prepared']);
  });
});
