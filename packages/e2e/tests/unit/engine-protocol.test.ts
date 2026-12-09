import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it, vi } from 'vitest';
import {
  connectEngine,
  defineEngine,
  describeEngine,
  ENGINE_METHODS,
  ENGINE_PROTOCOL_VERSION,
  KNOWN_LOCATOR_ACTION_KINDS,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  EngineError,
  loopbackTransport,
  serveEngine,
  socketTransport,
  spawnTransport,
  TestError,
  type ConnectEngineOptions,
  type EngineApp,
  type EngineCall,
  type EngineDisposable,
  type EngineEvent,
  type EngineHandle,
  type EngineManifest,
  type EngineMethod,
  type EngineSpec,
  type EngineStartOptions,
  type EngineStorageData,
  type EngineTransport,
  type JsonValue,
  type LocatorExpression,
  type RemoteHandle,
  type SemanticNode,
} from '@e2e-dev/core/lib/engine/index';
import { ConfigurationError, TestTimeoutError } from '@e2e-dev/core/lib/internal/errors';
import { encodeLocatorAction, decodeLocatorAction } from '@e2e-dev/core/lib/engine/protocol/protocol';
import { Connection } from '@e2e-dev/core/lib/engine/protocol/connection';
import type { CrashMode } from '../fixtures/protocol-server.ts';

const node = (id: string, name: string, role = 'button'): SemanticNode => ({ ref: { id, revision: '' }, role, name });

const ROOT: SemanticNode = { ref: { id: 'root', revision: '' }, role: 'root', children: [node('n1', 'Save'), node('n2', 'Cancel')] };

const VIEWPORT = { width: 1280, height: 720 };

const APP: EngineApp = { declared: {} };

const CANCEL: LocatorExpression = {
  kind: 'query',
  query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Cancel', exact: true } },
};

const call = (signal: AbortSignal = new AbortController().signal, extra: Partial<EngineCall> = {}): EngineCall => ({ signal, timeoutMs: 1000, origin: 'test', ...extra });

const disposal = (): { signal: AbortSignal } => ({ signal: new AbortController().signal });

const startOptions = (onNotice: (line: string) => void = () => {}, signal: AbortSignal = new AbortController().signal): EngineStartOptions<JsonValue> => ({
  app: APP,
  projectRoot: process.cwd(),
  headed: false,
  signal,
  onNotice,
});

/** A handle of the toy engine: which `open` of its worker made it. */
interface ToyHandle extends EngineDisposable {
  readonly index: number;
}

type ToySpec = EngineSpec<ToyHandle, JsonValue, string, {}>;

type Remote = EngineHandle<RemoteHandle, JsonValue>;

const toyWorker = () => {
  let handles = 0;
  return {
    open: async (): Promise<ToyHandle> => {
      handles += 1;
      return { index: handles - 1, dispose: async () => {} };
    },
    dispose: async () => {},
  };
};

const toy = (extra: Partial<ToySpec> = {}): ToySpec => ({
  name: 'toy',
  version: '1.0.0',
  spiVersion: 2,
  platform: 'toy',
  start: async () => toyWorker(),
  observe: async () => ({ root: ROOT, viewport: VIEWPORT }),
  ...extra,
});

/** Serves `spec` in this process and returns the client handle over it. */
function overLoopback(spec: ToySpec, extra: Partial<Omit<ConnectEngineOptions, 'manifest' | 'transport'>> = {}) {
  const local = defineEngine(spec);
  const remote: Remote = connectEngine({ manifest: describeEngine(local), transport: loopbackTransport(local), ...extra });
  return { local, remote };
}

/** A loopback transport that records the role of every connection it opens. */
function recording(engine: EngineHandle, roles: string[]): EngineTransport {
  const loopback = loopbackTransport(engine);
  return {
    label: 'recording',
    open: (context) => {
      roles.push(context.role);
      return loopback.open(context);
    },
  };
}

/** Starts a worker on `remote` and opens one handle on it. */
async function opened(remote: Remote, onNotice?: (line: string) => void) {
  const worker = await remote.start(startOptions(onNotice));
  const handle = await worker.open({ signal: new AbortController().signal });
  return { worker, handle };
}

describe('engine protocol', () => {
  it('carries a read request and computed values through JSON-RPC, the handle first and the call last', async () => {
    const read = vi.fn<NonNullable<ToySpec['readStyle']>>(async () => ({ color: 'rgb(255, 0, 0)' }));
    const { remote } = overLoopback(toy({ readStyle: read }));
    expect(remote.capabilities.has('computed-style')).toBe(true);
    const { worker, handle } = await opened(remote);
    const ref = { id: 'n1', revision: '1' };
    await expect(remote.readStyle!(handle, ref, ['color'], call())).resolves.toEqual({ color: 'rgb(255, 0, 0)' });
    expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ index: 0 }), ref, ['color'], expect.objectContaining({ origin: 'test', timeoutMs: 1000 }));
    await worker.dispose(disposal());
    expect(() => defineEngine({ name: 'bad', version: '1', spiVersion: 2, platform: 'fake', start: toy().start, readStyle: read })).toThrow(/readStyle without observe/);
  });

  it('declares the same capabilities and members over the protocol as the engine itself', () => {
    const { local, remote } = overLoopback(
      toy({
        actions: { kinds: ['tap', 'fill'], modifiers: true },
        perform: async () => {},
        keyboard: { type: async () => {}, press: async () => {} },
        screens: { list: async () => [], focus: async () => {}, close: async () => {} },
        storage: { get: async () => ({ data: new Uint8Array() }), set: async () => {} },
        navigate: async () => {},
        reset: async () => {},
      }),
    );
    expect([...remote.capabilities].toSorted()).toEqual([...local.capabilities].toSorted());
    expect(remote.actions).toEqual({ kinds: ['tap', 'fill'], modifiers: true });
    expect(Object.keys(remote.keyboard ?? {}).toSorted()).toEqual(['press', 'type']);
    expect(Object.keys(remote.screens ?? {}).toSorted()).toEqual(['close', 'focus', 'list']);
    expect(remote.navigate).toBeTypeOf('function');
    expect(remote.reset).toBeTypeOf('function');
    expect(remote.back).toBeUndefined();
    expect(describeEngine(remote)).toEqual(describeEngine(local));
  });

  it('encodes only wire payload bytes and keeps ordinary path actions unchanged', () => {
    const bytes = new Uint8Array([17, 0, 128, 255, 18]).subarray(1, 4);
    const action = { kind: 'setInputFilePayloads', files: [
      { name: 'a.bin', mimeType: 'application/octet-stream', buffer: bytes },
      { name: 'empty.bin', mimeType: 'application/octet-stream', buffer: new Uint8Array() },
    ] } as const;
    const wire = encodeLocatorAction(action);
    expect(wire).toEqual({ kind: 'setInputFilePayloads', files: [
      { name: 'a.bin', mimeType: 'application/octet-stream', buffer: 'AID/' },
      { name: 'empty.bin', mimeType: 'application/octet-stream', buffer: '' },
    ] });
    expect(decodeLocatorAction(JSON.parse(JSON.stringify(wire)))).toEqual(action);
    const paths = { kind: 'setInputFiles', paths: ['a.bin'] } as const;
    expect(encodeLocatorAction(paths)).toBe(paths);
    expect(decodeLocatorAction(paths)).toBe(paths);
  });

  it('negotiates payload uploads and preserves their bytes over JSON-RPC', async () => {
    const perform = vi.fn<NonNullable<ToySpec['perform']>>(async () => undefined);
    const { local, remote } = overLoopback(toy({ actions: { kinds: KNOWN_LOCATOR_ACTION_KINDS }, perform }));
    expect(remote.actions?.kinds).toContain('setInputFilePayloads');
    const { worker, handle } = await opened(remote);
    const action = { kind: 'setInputFilePayloads', files: [{ name: 'binary.bin', mimeType: 'application/octet-stream', buffer: new Uint8Array([0, 128, 255]) }] } as const;
    await local.perform!({ index: 0, dispose: async () => {} }, { id: 'root', revision: '1' }, action, call());
    expect(perform.mock.calls[0]?.[2]).toBe(action);
    perform.mockClear();
    await remote.perform!(handle, { id: 'root', revision: '1' }, action, call());
    expect(perform).toHaveBeenCalledWith(expect.anything(), expect.anything(), action, expect.anything());
    await worker.dispose(disposal());
    const legacy = overLoopback(toy({ actions: { kinds: LOCATOR_ACTION_KINDS }, perform }));
    expect(legacy.remote.actions?.kinds).not.toContain('setInputFilePayloads');
  });

  it('advertises multiTap with tap modifiers and carries its count and modifiers over JSON-RPC unchanged', async () => {
    const perform = vi.fn<NonNullable<ToySpec['perform']>>(async () => undefined);
    const { remote } = overLoopback(toy({ actions: { kinds: ['tap', 'multiTap'], modifiers: true }, perform }));
    expect(remote.actions).toEqual({ kinds: ['tap', 'multiTap'], modifiers: true });
    const { worker, handle } = await opened(remote);
    const action = { kind: 'multiTap', count: 3, modifiers: ['Shift'] } as const;
    await remote.perform!(handle, { id: 'root', revision: '1' }, action, call());
    expect(perform).toHaveBeenCalledWith(expect.anything(), { id: 'root', revision: '1' }, action, expect.anything());
    await worker.dispose(disposal());
  });

  it('advertises scrollTo and carries its edge over JSON-RPC unchanged', async () => {
    const perform = vi.fn<NonNullable<ToySpec['perform']>>(async () => undefined);
    const { remote } = overLoopback(toy({ actions: { kinds: ['swipe', 'scrollTo'] }, perform }));
    expect(remote.actions?.kinds).toContain('scrollTo');
    const { worker, handle } = await opened(remote);
    const action = { kind: 'scrollTo', edge: 'bottom' } as const;
    await remote.perform!(handle, { id: 'root', revision: '1' }, action, call());
    expect(perform).toHaveBeenCalledWith(expect.anything(), expect.anything(), action, expect.anything());
    await worker.dispose(disposal());
  });

  it('carries observe options out and a snapshot with its pixels back byte for byte', async () => {
    const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255, 7]);
    const asked: unknown[] = [];
    const { remote } = overLoopback(
      toy({
        observe: async (_handle, options) => {
          asked.push(options);
          return { root: ROOT, viewport: { width: 10, height: 10 }, pixels: { data, mediaType: 'image/png', width: 20, height: 60, scale: 2, scroll: { x: 0, y: 40 } } };
        },
      }),
    );
    const { worker, handle } = await opened(remote);
    const snapshot = await remote.observe!(handle, { pixels: true, fullPage: true }, call());
    expect(asked).toEqual([{ pixels: true, fullPage: true }]);
    expect(snapshot.root).toEqual(ROOT);
    expect(snapshot.pixels?.data).toEqual(data);
    expect(snapshot.pixels?.data).toBeInstanceOf(Uint8Array);
    expect(snapshot.pixels?.scale).toBe(2);
    expect(snapshot.pixels?.scroll).toEqual({ x: 0, y: 40 });
    await worker.dispose(disposal());
  });

  it('carries every operation\'s arguments by name, the handle first and the call, with its screen, last', async () => {
    const seen: string[] = [];
    const note = (entry: string, received: EngineCall): void => {
      seen.push(received.screenId === undefined ? entry : `${entry} @${received.screenId}`);
    };
    const { remote } = overLoopback(
      toy({
        locate: async (_handle, expression, received) => {
          note(`locate ${expression.kind}`, received);
          return [node('n2', 'Cancel')];
        },
        actions: { kinds: ['tap'] },
        perform: async (_handle, ref, action, received) => note(`perform ${ref.id} ${action.kind}`, received),
        pointerActions: { kinds: ['tap', 'longPress'] },
        performAt: async (_handle, point, action, received) => note(`performAt ${String(point.x)},${String(point.y)} ${action.kind}`, received),
        measureViewportIntersection: async (_handle, ref, received) => {
          note(`measure ${ref.id}`, received);
          return { intersects: true, ratio: 0.5 };
        },
        info: async (_handle, received) => {
          note('info', received);
          return { browser: 'toy 1' };
        },
        navigate: async (_handle, { url }, received) => note(`navigate ${url}`, received),
        back: async (_handle, received) => note('back', received),
        resize: async (_handle, { width, height }, received) => note(`resize ${String(width)}x${String(height)}`, received),
        restart: async (_handle, received) => note('restart', received),
        reset: async (_handle, received) => note('reset', received),
        flush: async (_handle, received) => note('flush', received),
        keyboard: {
          type: async (_handle, { text, replace }, received) => note(`type ${text} ${String(replace)}`, received),
          press: async (_handle, { key, modifiers }, received) => note(`press ${key} ${String(modifiers)}`, received),
          dismiss: async (_handle, received) => note('dismiss', received),
        },
        screens: {
          list: async (_handle, received) => {
            note('screens list', received);
            return [{ id: 's1', title: 'Home', focused: true, first: true }];
          },
          focus: async (_handle, { id }, received) => note(`screens focus ${id}`, received),
          close: async (_handle, { id }, received) => note(`screens close ${id}`, received),
          open: async (_handle, received) => {
            note('screens open', received);
            return { id: 's2', title: '', focused: false, first: false };
          },
        },
      }),
    );
    const { worker, handle } = await opened(remote);
    const onFirst = call(undefined, { screenId: 'first' });
    await expect(remote.locate!(handle, CANCEL, onFirst)).resolves.toEqual([node('n2', 'Cancel')]);
    await remote.perform!(handle, { id: 'n2', revision: '' }, { kind: 'tap' }, onFirst);
    await remote.performAt!(handle, { x: 3, y: 4 }, { kind: 'longPress', durationMs: 900 }, call());
    await expect(remote.measureViewportIntersection!(handle, { id: 'n2', revision: '' }, call())).resolves.toEqual({ intersects: true, ratio: 0.5 });
    await expect(remote.info!(handle, call())).resolves.toEqual({ browser: 'toy 1' });
    await remote.navigate!(handle, { url: 'https://shop.test/cart' }, call());
    await remote.back!(handle, call());
    await remote.resize!(handle, { width: 390, height: 844 }, call());
    await remote.restart!(handle, call());
    await remote.reset!(handle, call());
    await remote.flush!(handle, call());
    await remote.keyboard!.type(handle, { text: 'hello', replace: true }, onFirst);
    await remote.keyboard!.press(handle, { key: 'a', modifiers: ['Shift'] }, call());
    await remote.keyboard!.dismiss!(handle, call());
    await expect(remote.screens!.list(handle, call())).resolves.toEqual([{ id: 's1', title: 'Home', focused: true, first: true }]);
    await remote.screens!.focus(handle, { id: 's1' }, call());
    await remote.screens!.close(handle, { id: 's1' }, call());
    await expect(remote.screens!.open!(handle, call())).resolves.toEqual({ id: 's2', title: '', focused: false, first: false });
    expect(seen).toEqual([
      'locate query @first',
      'perform n2 tap @first',
      'performAt 3,4 longPress',
      'measure n2',
      'info',
      'navigate https://shop.test/cart',
      'back',
      'resize 390x844',
      'restart',
      'reset',
      'flush',
      'type hello true @first',
      'press a Shift',
      'dismiss',
      'screens list',
      'screens focus s1',
      'screens close s1',
      'screens open',
    ]);
    await worker.dispose(disposal());
  });

  it('carries storage as bytes both ways, with its expiry', async () => {
    let stored: EngineStorageData | undefined;
    const { remote } = overLoopback(
      toy({
        storage: {
          get: async () => ({ data: new Uint8Array([0, 128, 255]), expiresAt: '2027-01-01T00:00:00.000Z' }),
          set: async (_handle, storage) => {
            stored = storage;
          },
        },
      }),
    );
    const { worker, handle } = await opened(remote);
    const read = await remote.storage!.get(handle, call());
    expect(read).toEqual({ data: new Uint8Array([0, 128, 255]), expiresAt: '2027-01-01T00:00:00.000Z' });
    expect(read.data).toBeInstanceOf(Uint8Array);
    await remote.storage!.set(handle, { data: new Uint8Array([7, 0]) }, call());
    expect(stored).toEqual({ data: new Uint8Array([7, 0]) });
    expect(stored?.data).toBeInstanceOf(Uint8Array);
    await worker.dispose(disposal());
  });

  it('carries a screenshot\'s options out and its PNG bytes back', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1]);
    const asked: unknown[] = [];
    const { remote } = overLoopback(
      toy({
        artifacts: {
          screenshot: async (_handle, options) => {
            asked.push(options);
            return png;
          },
        },
      }),
    );
    const { worker, handle } = await opened(remote);
    const clip = { x: 0, y: 400, width: 10, height: 10 };
    const bytes = await remote.artifacts!.screenshot(handle, { fullPage: true, clip }, call());
    expect(bytes).toEqual(png);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(asked).toEqual([{ fullPage: true, clip }]);
    await worker.dispose(disposal());
  });

  it('moves a video file into the worker\'s staging directory and passes a link through', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'e2e-protocol-'));
    const file = path.join(outside, 'one.webm');
    writeFileSync(file, 'webm bytes');
    const startedAt = '2026-01-01T00:00:00.000Z';
    const { remote } = overLoopback(
      toy({
        artifacts: {
          screenshot: async () => new Uint8Array(),
          startVideo: async () => {},
          stopVideo: async () => [{ path: file, startedAt }, { url: 'https://videos.example/1', mediaType: 'video/mp4', startedAt }],
        },
      }),
    );
    const { worker, handle } = await opened(remote);
    await remote.artifacts!.startVideo!(handle, call());
    const segments = await remote.artifacts!.stopVideo!(handle, call());
    const [video, link] = segments;
    expect(link).toEqual({ url: 'https://videos.example/1', mediaType: 'video/mp4', startedAt });
    expect(video).toMatchObject({ startedAt, path: expect.stringMatching(/one\.webm$/) });
    const moved = (video as { path: string }).path;
    expect(readFileSync(moved, 'utf8')).toBe('webm bytes');
    expect(existsSync(file)).toBe(false);
    await worker.dispose(disposal());
    expect(existsSync(moved)).toBe(false);
    rmSync(outside, { recursive: true, force: true });
  });

  it('rethrows an engine error with its code and retryability, and a harness error with its category', async () => {
    let throwing: unknown;
    const { remote } = overLoopback(
      toy({
        actions: { kinds: ['tap'] },
        perform: async () => {
          throw throwing;
        },
      }),
    );
    const { worker, handle } = await opened(remote);
    const ref = { id: 'n1', revision: '' };
    throwing = new EngineError('NODE_STALE', 'gone', { retryable: true });
    await expect(remote.perform!(handle, ref, { kind: 'tap' }, call())).rejects.toMatchObject({ name: 'EngineError', code: 'NODE_STALE', retryable: true, message: 'gone' });
    throwing = new TestError('ACTION_FAILED', 'blocked', { details: { locator: 'x' } });
    await expect(remote.perform!(handle, ref, { kind: 'tap' }, call())).rejects.toMatchObject({ category: 'test', code: 'ACTION_FAILED', details: { locator: 'x' } });
    throwing = new Error('plain');
    const plain = await remote.perform!(handle, ref, { kind: 'tap' }, call()).catch((cause: unknown) => cause);
    expect(plain).toBeInstanceOf(Error);
    expect(plain).not.toBeInstanceOf(EngineError);
    expect((plain as Error).message).toBe('plain');
    await worker.dispose(disposal());
  });

  it('keeps a thrown error\'s stack and causes across the protocol', async () => {
    const inner = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const thrown = new Error('fetch failed', { cause: inner });
    const { remote } = overLoopback(
      toy({
        actions: { kinds: ['tap'] },
        perform: async () => {
          throw thrown;
        },
      }),
    );
    const { worker, handle } = await opened(remote);
    const received = (await remote.perform!(handle, { id: 'n1', revision: '' }, { kind: 'tap' }, call()).catch((cause: unknown) => cause)) as Error;
    expect(received.stack).toBe(thrown.stack);
    expect(received.cause).toMatchObject({ message: 'connect ECONNREFUSED', code: 'ECONNREFUSED', stack: inner.stack });
    await worker.dispose(disposal());
  });

  it('detaches from a caller\'s signal once the worker\'s connection closes', async () => {
    const live = new AbortController().signal;
    const { remote } = overLoopback(toy());
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const worker = await remote.start(startOptions(undefined, live));
      const handle = await worker.open({ signal: live });
      await remote.observe!(handle, {}, call(live));
      await handle.dispose({ signal: live });
      await worker.dispose({ signal: live });
    }
    expect(getEventListeners(live, 'abort')).toHaveLength(0);
  });

  it('aborts the server-side signal when the client aborts, including one already aborted', async () => {
    const seen: AbortSignal[] = [];
    const { remote } = overLoopback(
      toy({
        actions: { kinds: ['tap'] },
        perform: async (_handle, _ref, _action, received) => {
          seen.push(received.signal);
          if (received.signal.aborted) return;
          await new Promise((resolve) => received.signal.addEventListener('abort', resolve, { once: true }));
        },
      }),
    );
    const { worker, handle } = await opened(remote);
    const controller = new AbortController();
    const pending = remote.perform!(handle, { id: 'n1', revision: '' }, { kind: 'tap' }, call(controller.signal));
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await pending;
    expect(seen[0]?.aborted).toBe(true);
    await remote.perform!(handle, { id: 'n1', revision: '' }, { kind: 'tap' }, call(controller.signal));
    expect(seen[1]?.aborted).toBe(true);
    await worker.dispose(disposal());
  });

  it('carries the abort reason, so an engine rethrowing it raises what it would in process', async () => {
    const reasons: unknown[] = [];
    const { remote } = overLoopback(
      toy({
        actions: { kinds: ['tap'] },
        perform: async (_handle, _ref, _action, received) => {
          if (!received.signal.aborted) await new Promise((resolve) => received.signal.addEventListener('abort', resolve, { once: true }));
          reasons.push(received.signal.reason);
        },
      }),
    );
    const { worker, handle } = await opened(remote);
    const controller = new AbortController();
    const pending = remote.perform!(handle, { id: 'n1', revision: '' }, { kind: 'tap' }, call(controller.signal));
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(new TestTimeoutError('test timed out after 1000ms'));
    await pending;
    await remote.perform!(handle, { id: 'n1', revision: '' }, { kind: 'tap' }, call(controller.signal));
    const bare = new AbortController();
    bare.abort();
    await remote.perform!(handle, { id: 'n1', revision: '' }, { kind: 'tap' }, call(bare.signal));
    expect(reasons[0]).toMatchObject({ category: 'test', code: 'TEST_TIMEOUT', message: 'test timed out after 1000ms' });
    expect(reasons[1]).toMatchObject({ category: 'test', code: 'TEST_TIMEOUT' });
    expect((reasons[2] as Error).name).toBe('AbortError');
    await worker.dispose(disposal());
  });

  it('gives each call a fresh signal on the server, apart from the lifecycle\'s, and a lifecycle signal one only while its request runs', async () => {
    const lifecycle: AbortSignal[] = [];
    const calls: AbortSignal[] = [];
    const { remote } = overLoopback(
      toy({
        actions: { kinds: ['tap'] },
        perform: async (_handle, _ref, _action, received) => {
          calls.push(received.signal);
        },
        start: async ({ signal }) => {
          lifecycle.push(signal);
          return {
            open: async ({ signal: opening }) => {
              lifecycle.push(opening);
              return { index: 0, dispose: async ({ signal: disposing }) => void lifecycle.push(disposing) };
            },
            dispose: async () => {},
          };
        },
      }),
    );
    const signal = new AbortController().signal;
    const worker = await remote.start(startOptions(undefined, signal));
    const handle = await worker.open({ signal });
    await remote.perform!(handle, { id: 'n1', revision: '' }, { kind: 'tap' }, call(signal));
    await remote.perform!(handle, { id: 'n1', revision: '' }, { kind: 'tap' }, call(signal));
    await handle.dispose({ signal });
    expect(lifecycle).toHaveLength(3);
    // Each lifecycle request settled before the next: the server held none of their signals between them.
    expect(lifecycle[1]).not.toBe(lifecycle[0]);
    expect(lifecycle[2]).not.toBe(lifecycle[1]);
    expect(calls[1]).not.toBe(calls[0]);
    expect(calls[0]).not.toBe(lifecycle[0]);
    await worker.dispose(disposal());
  });

  it('refuses an operation on a handle that is not open, and an open on a disposed worker', async () => {
    const { remote } = overLoopback(toy());
    const { worker, handle } = await opened(remote);
    const other = await worker.open({ signal: new AbortController().signal });
    await handle.dispose(disposal());
    await expect(remote.observe!(handle, {}, call())).rejects.toMatchObject({ name: 'EngineError', code: 'INVALID_STATE' });
    await expect(remote.observe!({ id: other.id, dispose: async () => {} }, {}, call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(remote.observe!(other, {}, call())).resolves.toMatchObject({ root: ROOT });
    await worker.dispose(disposal());
    await expect(remote.observe!(other, {}, call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(worker.open({ signal: new AbortController().signal })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(other.dispose(disposal())).resolves.toBeUndefined();
    await expect(worker.dispose(disposal())).resolves.toBeUndefined();
  });

  it('starts each worker on a connection of its own, with its own worker data and handles', async () => {
    const roles: string[] = [];
    const workers: unknown[] = [];
    const indexes: number[] = [];
    const local = defineEngine(
      toy({
        start: async ({ worker }) => {
          workers.push(worker);
          return toyWorker();
        },
        observe: async (handle) => {
          indexes.push(handle.index);
          return { root: ROOT, viewport: VIEWPORT };
        },
      }),
    );
    const remote: Remote = connectEngine({ manifest: describeEngine(local), transport: recording(local, roles) });
    const first = await remote.start({ ...startOptions(), worker: { device: 'a' } });
    const second = await remote.start({ ...startOptions(), worker: { device: 'b' } });
    const a = await first.open({ signal: new AbortController().signal });
    const b = await second.open({ signal: new AbortController().signal });
    const b2 = await second.open({ signal: new AbortController().signal });
    expect(b2.id).not.toBe(b.id);
    await first.dispose(disposal());
    await remote.observe!(b, {}, call());
    await remote.observe!(b2, {}, call());
    await expect(remote.observe!(a, {}, call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await second.dispose(disposal());
    expect(roles).toEqual(['worker', 'worker']);
    expect(workers).toEqual([{ device: 'a' }, { device: 'b' }]);
    expect(indexes).toEqual([0, 1]);
  });

  it('runs the lifecycle in order across a run and a worker connection, and keeps basicAuth off the app', async () => {
    const calls: string[] = [];
    const roles: string[] = [];
    const local = defineEngine(
      toy({
        async prepare({ maxWorkers, targetName, app, onNotice }) {
          onNotice(`preparing ${targetName}`);
          calls.push(`prepare ${String(maxWorkers)} ${JSON.stringify(app.declared)}`);
          return {
            workers: [{ device: 'a' }, { device: 'b' }],
            dispose: async ({ reuseSignal }) => void calls.push(`prepared dispose ${String(reuseSignal)}`),
          };
        },
        async start({ worker, app, onNotice }) {
          onNotice(`starting ${JSON.stringify(worker)}`);
          calls.push(`start ${JSON.stringify(worker)} ${JSON.stringify(app.declared)}`);
          return {
            open: async ({ basicAuth, traced }) => {
              calls.push(`open ${JSON.stringify(basicAuth)} ${String(traced)}`);
              return { index: 0, dispose: async ({ reuseSignal }) => void calls.push(`handle dispose ${String(reuseSignal)}`) };
            },
            dispose: async ({ reuseSignal }) => void calls.push(`worker dispose ${reuseSignal === undefined ? 'final' : `reuse ${String(reuseSignal.aborted)}`}`),
          };
        },
      }),
    );
    const remote: Remote = connectEngine({ manifest: describeEngine(local), transport: recording(local, roles) });
    const app: EngineApp = { origin: 'https://shop.test', declared: { url: 'https://shop.test', basicAuth: { username: 'u', password: 'p' } } };
    const notices: string[] = [];
    const prepared = await remote.prepare!({
      runId: 'run',
      targetName: 'toy',
      app,
      projectRoot: process.cwd(),
      headed: false,
      maxWorkers: 2,
      signal: new AbortController().signal,
      onNotice: (line) => notices.push(`run: ${line}`),
    });
    expect(prepared.workers).toEqual([{ device: 'a' }, { device: 'b' }]);
    const worker = await remote.start({ ...startOptions((line) => notices.push(`worker: ${line}`)), app, worker: prepared.workers![1]! });
    const handle = await worker.open({ basicAuth: { username: 'u', password: 'p' }, traced: true, signal: new AbortController().signal });
    await handle.dispose(disposal());
    await worker.dispose({ signal: new AbortController().signal, reuseSignal: new AbortController().signal });
    await prepared.dispose!(disposal());
    expect(calls).toEqual([
      'prepare 2 {"url":"https://shop.test"}',
      'start {"device":"b"} {"url":"https://shop.test"}',
      'open {"username":"u","password":"p"} true',
      'handle dispose undefined',
      'worker dispose reuse false',
      'prepared dispose undefined',
    ]);
    expect(notices).toEqual(['run: preparing toy', 'worker: starting {"device":"b"}']);
    expect(roles).toEqual(['run', 'worker']);
  });

  it('prepares each target that shares one handle on a run connection of its own', async () => {
    const roles: string[] = [];
    const disposed: string[] = [];
    const local = defineEngine(
      toy({
        async prepare({ targetName }) {
          return { dispose: async () => void disposed.push(targetName) };
        },
      }),
    );
    const remote: Remote = connectEngine({ manifest: describeEngine(local), transport: recording(local, roles) });
    const prepare = (targetName: string) =>
      remote.prepare!({ runId: 'run', targetName, projectRoot: process.cwd(), app: APP, maxWorkers: 1, headed: false, signal: new AbortController().signal, onNotice: () => {} });
    const a = await prepare('a');
    const b = await prepare('b');
    expect(a.workers).toBeUndefined();
    await Promise.all([a.dispose!(disposal()), b.dispose!(disposal())]);
    expect(disposed.toSorted()).toEqual(['a', 'b']);
    expect(roles).toEqual(['run', 'run']);
  });

  it('delivers a handle\'s events and failures in order, from the moment it opens until it is disposed', async () => {
    let emit: ((event: EngineEvent) => void) | undefined;
    let fail: ((error: unknown) => void) | undefined;
    const data = new Uint8Array([1, 2, 255]);
    const { remote } = overLoopback(
      toy({
        start: async () => ({
          open: async ({ onEvent, onError }) => {
            onEvent?.({ type: 'console', level: 'info', text: 'opening' });
            emit = onEvent;
            fail = onError;
            return { index: 0, dispose: async () => {} };
          },
          dispose: async () => {},
        }),
      }),
    );
    const worker = await remote.start(startOptions());
    const received: unknown[] = [];
    const handle = await worker.open({ traced: true, signal: new AbortController().signal, onEvent: (event) => received.push(event), onError: (error) => received.push(error) });
    emit?.({ type: 'navigation', line: 'navigated to /home' });
    emit?.({ type: 'snapshot', snapshot: { root: ROOT, viewport: VIEWPORT, pixels: { data, mediaType: 'image/png', width: 1, height: 1, scale: 1 } } });
    fail?.(new EngineError('NOT_ACTIONABLE', 'a dialog is open', { retryable: false }));
    await vi.waitFor(() => expect(received).toHaveLength(4));
    expect(received.slice(0, 2)).toEqual([
      { type: 'console', level: 'info', text: 'opening' },
      { type: 'navigation', line: 'navigated to /home' },
    ]);
    expect(received[2]).toMatchObject({ type: 'snapshot', snapshot: { root: ROOT, pixels: { data } } });
    expect((received[2] as { snapshot: { pixels: { data: unknown } } }).snapshot.pixels.data).toBeInstanceOf(Uint8Array);
    expect(received[3]).toMatchObject({ name: 'EngineError', code: 'NOT_ACTIONABLE', message: 'a dialog is open' });
    await handle.dispose(disposal());
    emit?.({ type: 'console', level: 'info', text: 'after dispose' });
    fail?.(new Error('after dispose'));
    const next = await worker.open({ signal: new AbortController().signal });
    await remote.observe!(next, {}, call());
    expect(received).toHaveLength(4);
    await worker.dispose(disposal());
  });

  it('moves a download into the worker\'s staging directory and drops one it cannot stage', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'e2e-protocol-'));
    const file = path.join(outside, 'report.csv');
    writeFileSync(file, 'a,b');
    let emit: ((event: EngineEvent) => void) | undefined;
    const { remote } = overLoopback(
      toy({
        start: async () => ({
          open: async ({ onEvent }) => {
            emit = onEvent;
            return { index: 0, dispose: async () => {} };
          },
          dispose: async () => {},
        }),
      }),
    );
    const notices: string[] = [];
    const events: EngineEvent[] = [];
    const worker = await remote.start(startOptions((line) => notices.push(line)));
    await worker.open({ signal: new AbortController().signal, onEvent: (event) => events.push(event) });
    emit?.({ type: 'download', path: file, suggestedFilename: 'report.csv' });
    emit?.({ type: 'download', path: 'relative.csv' });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    expect(events[0]).toMatchObject({ type: 'download', suggestedFilename: 'report.csv' });
    const staged = (events[0] as { path: string }).path;
    expect(staged).not.toBe(file);
    expect(readFileSync(staged, 'utf8')).toBe('a,b');
    expect(existsSync(file)).toBe(false);
    expect(notices[0]).toMatch(/reported a download outside the worker's staging directory, dropped: "relative\.csv"/);
    await worker.dispose(disposal());
    expect(existsSync(staged)).toBe(false);
    rmSync(outside, { recursive: true, force: true });
  });

  it('opens a doctor connection, never one for an already aborted signal, and gives an aborted doctor its grace', async () => {
    const roles: string[] = [];
    const stopped: string[] = [];
    const local = defineEngine(
      toy({
        doctor: ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => setTimeout(() => {
              stopped.push('stopped');
              resolve([]);
            }, 100));
          }),
      }),
    );
    const remote: Remote = connectEngine({ manifest: describeEngine(local), transport: recording(local, roles) });
    const options = (signal: AbortSignal) => ({ app: APP, projectRoot: process.cwd(), headed: false, signal, onNotice: () => {} });
    await expect(remote.doctor!(options(AbortSignal.abort()))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(roles).toEqual([]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(remote.doctor!(options(controller.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(roles).toEqual(['doctor']);
    expect(stopped).toEqual(['stopped']);
  });

  it('runs doctor over the protocol with its options and notices and returns its findings', async () => {
    const seen: { headed: boolean; projectRoot: string }[] = [];
    const { remote } = overLoopback(
      toy({
        async doctor({ headed, projectRoot, onNotice }) {
          seen.push({ headed, projectRoot });
          onNotice('checking the toolchain');
          return [{ id: 'toolchain', status: 'warn', message: 'downloads on first run' }];
        },
      }),
    );
    const notices: string[] = [];
    const findings = await remote.doctor!({ app: APP, projectRoot: process.cwd(), headed: true, signal: new AbortController().signal, onNotice: (line) => notices.push(line) });
    expect(findings).toEqual([{ id: 'toolchain', status: 'warn', message: 'downloads on first run' }]);
    expect(seen).toEqual([{ headed: true, projectRoot: process.cwd() }]);
    expect(notices).toEqual(['checking the toolchain']);
    expect(overLoopback(toy()).remote.doctor).toBeUndefined();
  });

  it('answers locators on the client from observations when asked to', async () => {
    const { remote } = overLoopback(toy(), { resolveLocators: true });
    expect(remote.capabilities.has('location')).toBe(true);
    const { worker, handle } = await opened(remote);
    const nodes = await remote.locate!(handle, CANCEL, call());
    expect(nodes.map((match) => match.ref.id)).toEqual(['n2']);
    await worker.dispose(disposal());
  });

  it('checks a target\'s app with the validate the client declares, never over a connection', () => {
    const roles: string[] = [];
    const local = defineEngine(toy());
    const remote = connectEngine({
      manifest: describeEngine(local),
      transport: recording(local, roles),
      validate: (app, { fileApp }) => {
        if (fileApp === true) throw new ConfigurationError('INVALID_CONFIG', 'toy cannot read the runner\'s disk');
        return typeof app.bundleId === 'string' ? { appIdentity: app.bundleId } : {};
      },
    });
    expect(remote.validate!({ bundleId: 'dev.toy' }, {})).toEqual({ appIdentity: 'dev.toy' });
    expect(() => remote.validate!({ url: 'file:///tmp/app.html' }, { fileApp: true })).toThrow(/cannot read the runner's disk/);
    expect(roles).toEqual([]);
    expect(overLoopback(toy()).remote.validate).toBeUndefined();
  });

  it('refuses a server whose manifest differs from the declared one', async () => {
    const local = defineEngine(toy({ version: '2.0.0' }));
    const remote = connectEngine({ manifest: { ...describeEngine(local), version: '1.0.0' }, transport: loopbackTransport(local) });
    await expect(remote.start(startOptions())).rejects.toThrow(/version is "2.0.0", declared "1.0.0"/);
    const modifiers = connectEngine({
      manifest: { ...describeEngine(defineEngine(toy())), methods: ['engine/observe', 'engine/perform'], actions: { kinds: ['tap'], modifiers: true } },
      transport: loopbackTransport(defineEngine(toy({ actions: { kinds: ['tap'] }, perform: async () => {} }))),
    });
    await expect(modifiers.start(startOptions())).rejects.toThrow(/actions\.modifiers is false, declared true/);
  });

  it('describes an engine with a manifest the published schema accepts, and the schema names every method and kind', () => {
    interface KindsSchema {
      readonly properties: { readonly kinds: { readonly items: { readonly enum: readonly string[] } } };
    }
    const schema = JSON.parse(readFileSync(fileURLToPath(new URL('../../schema/engine-manifest-v1.schema.json', import.meta.url)), 'utf8')) as {
      properties: { spiVersion: { const: unknown }; methods: { items: { enum: readonly string[] } }; actions: KindsSchema; pointerActions: KindsSchema };
    };
    expect(schema.properties.spiVersion.const).toBe(2);
    expect(schema.properties.methods.items.enum).toEqual([...ENGINE_METHODS]);
    expect(schema.properties.actions.properties.kinds.items.enum).toEqual([...KNOWN_LOCATOR_ACTION_KINDS]);
    expect(schema.properties.pointerActions.properties.kinds.items.enum).toEqual([...POINTER_ACTION_KINDS]);
    const validate = new Ajv2020({ strict: false }).compile(schema);
    const local = defineEngine(
      toy({
        prepare: async () => ({}),
        doctor: async () => [],
        actions: { kinds: ['tap', 'blur'], modifiers: true },
        perform: async () => {},
        pointerActions: { kinds: ['tap'] },
        performAt: async () => {},
        keyboard: { type: async () => {}, press: async () => {} },
        screens: { list: async () => [], focus: async () => {}, close: async () => {} },
        storage: { get: async () => ({ data: new Uint8Array() }), set: async () => {} },
        artifacts: { screenshot: async () => new Uint8Array(), startVideo: async () => {}, stopVideo: async () => [] },
      }),
    );
    const described = describeEngine(local);
    expect(validate(described)).toBe(true);
    expect(described.actions).toEqual({ kinds: ['tap', 'blur'], modifiers: true });
    expect(described.methods).toContain('screens/focus');
    expect(connectEngine({ manifest: described, transport: loopbackTransport(local) }).capabilities).toEqual(local.capabilities);
    const base = { name: 'x', version: '1', spiVersion: 2, platform: 'x' };
    expect(validate({ ...base, methods: ['engine/observe'] })).toBe(true);
    for (const refused of [
      { name: 'x', version: '1', spiVersion: 2, methods: ['engine/observe'] },
      { ...base, spiVersion: 1, methods: ['engine/observe'] },
      { ...base, methods: ['engine/observe', 'engine/teleport'] },
      { ...base, methods: ['engine/viewportIntersection'] },
      { ...base, methods: ['engine/readStyle'] },
      { ...base, methods: ['engine/observe'], actions: { kinds: ['tap'] } },
      { ...base, methods: ['engine/observe', 'engine/perform'] },
      { ...base, methods: ['engine/observe', 'engine/perform'], actions: ['tap'] },
      { ...base, methods: ['engine/observe', 'engine/perform'], actions: { kinds: ['teleport'] } },
      { ...base, methods: ['engine/observe', 'engine/perform'], actions: { kinds: [] } },
      { ...base, methods: ['engine/observe', 'engine/perform'], actions: { kinds: ['tap'], modifiers: 'yes' } },
      { ...base, methods: ['engine/observe'], pointerActions: { kinds: ['tap'] } },
      { ...base, methods: ['engine/observe', 'engine/measureViewportIntersection'] },
      { ...base, methods: ['engine/locate'] },
      { ...base, methods: ['engine/observe', 'keyboard/type'] },
      { ...base, methods: ['engine/observe', 'screens/list', 'screens/focus'] },
      { ...base, methods: ['storage/get'] },
      { ...base, methods: ['artifacts/screenshot', 'artifacts/startVideo'] },
      { ...base, methods: ['artifacts/startVideo', 'artifacts/stopVideo'] },
    ]) {
      expect(validate(refused), JSON.stringify(refused)).toBe(false);
      expect(() => connectEngine({ manifest: refused as never, transport: loopbackTransport(local) }), JSON.stringify(refused)).toThrow(ConfigurationError);
    }
    // Fields the manifest no longer has: the schema refuses them.
    for (const retired of [{ tapModifiers: true }, { fullPageScreenshots: true }, { selectsDevice: true }, { isolation: 'attempt' }, { grantsAllPermissions: true }, { fileApps: true }]) {
      expect(validate({ ...base, methods: ['engine/observe'], ...retired }), JSON.stringify(retired)).toBe(false);
    }
  });

  it('rejects a malformed manifest at config load', () => {
    const transport = loopbackTransport(defineEngine(toy()));
    const base = { name: 'x', version: '1', spiVersion: 2 as const, platform: 'x' };
    expect(() => connectEngine({ manifest: { ...base, methods: ['engine/teleport' as never] }, transport })).toThrow(ConfigurationError);
    expect(() => connectEngine({ manifest: { ...base, methods: ['engine/perform'] }, transport })).toThrow(/perform without observe/);
    expect(() => connectEngine({ manifest: { ...base, methods: ['engine/observe', 'engine/perform'] }, transport })).toThrow(/perform without actions/);
    expect(() => connectEngine({ manifest: { ...base, methods: ['engine/observe', 'engine/perform'], actions: ['tap'] as never }, transport })).toThrow(/actions must be an object/);
    expect(() => connectEngine({ manifest: { ...base, methods: ['engine/observe', 'engine/observe'] }, transport })).toThrow(/twice/);
    expect(() => connectEngine({ manifest: { ...base, spiVersion: 1 as never, methods: ['engine/observe'] }, transport })).toThrow(/spiVersion 1/);
    expect(() => connectEngine({ manifest: { name: 'x', version: '1', spiVersion: 2, methods: ['engine/observe'] } as never, transport })).toThrow(/engine "x": platform must be a non-empty string/);
    // The schema cannot require engine/locate beside it: resolveLocators builds locate on the client.
    const measuring = { ...base, methods: ['engine/observe', 'engine/measureViewportIntersection'] as EngineMethod[] };
    expect(() => connectEngine({ manifest: measuring, transport })).toThrow(/measureViewportIntersection without locate/);
    expect(connectEngine({ manifest: measuring, transport, resolveLocators: true }).capabilities.has('viewport-intersection')).toBe(true);
  });
});

describe('engine protocol over a child process', () => {
  const server = fileURLToPath(new URL('../fixtures/protocol-server.ts', import.meta.url));
  const manifest = (): EngineManifest => ({
    name: 'toy-server',
    version: '1.0.0',
    spiVersion: 2,
    platform: 'toy',
    methods: ['engine/observe', 'engine/perform'],
    actions: { kinds: ['tap'] },
  });

  it('drives an engine in its own process and stops it when the worker is disposed', async () => {
    const remote = connectEngine({ manifest: manifest(), transport: spawnTransport({ command: process.execPath, args: [server] }) });
    const notices: string[] = [];
    const worker = await remote.start({ ...startOptions((line) => notices.push(line)), worker: { slot: 0 } });
    const handle = await worker.open({ signal: new AbortController().signal });
    const snapshot = await remote.observe!(handle, {}, call());
    expect(snapshot.location).toMatch(/^pid:\d+$/);
    expect(snapshot.location).not.toBe(`pid:${String(process.pid)}`);
    await remote.perform!(handle, { id: 'n1', revision: '' }, { kind: 'tap' }, call());
    expect(notices).toEqual(['start worker {"slot":0}']);
    await worker.dispose(disposal());
    const pid = Number(snapshot.location?.slice('pid:'.length));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('stops a server that hangs in doctor and ignores SIGTERM before doctor settles', async () => {
    const remote = connectEngine({
      manifest: { ...manifest(), methods: [...manifest().methods, 'lifecycle/doctor'] },
      transport: spawnTransport({ command: process.execPath, args: [server] }),
      initializationOptions: { hangDoctor: true },
    });
    const controller = new AbortController();
    let pid = 0;
    const onNotice = (line: string): void => {
      pid = Number(line.slice('pid:'.length));
      controller.abort();
    };
    await expect(remote.doctor!({ app: APP, projectRoot: process.cwd(), headed: false, signal: controller.signal, onNotice })).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 15_000);

  /** A worker and handle on the toy server, which crashes on `observe` in `crashMode`. */
  async function crashing(crashMode?: CrashMode) {
    const remote = connectEngine({
      manifest: manifest(),
      transport: spawnTransport({ command: process.execPath, args: [server] }),
      initializationOptions: crashMode === undefined ? { crashOnObserve: true } : { crashOnObserve: true, crashMode },
    });
    const { worker, handle } = await opened(remote);
    return { remote, worker, handle };
  }

  /** Disposing a worker whose server is gone fails with the closed connection, and still releases it. */
  async function disposeCrashed(worker: { dispose: (options: { signal: AbortSignal }) => Promise<void> }): Promise<void> {
    await expect(worker.dispose(disposal())).rejects.toThrow(/closed the connection/);
  }

  it('fails a request with the server stderr when the process dies mid-call', async () => {
    const { remote, worker, handle } = await crashing();
    await expect(remote.observe!(handle, {}, call())).rejects.toThrow(/closed the connection[\s\S]*crashing on purpose/);
    await disposeCrashed(worker);
  });

  it('waits for the exit code and stderr of a server whose stdout closed before it exited', async () => {
    const { remote, worker, handle } = await crashing('stdout-first');
    const start = Date.now();
    await expect(remote.observe!(handle, {}, call())).rejects.toThrow(/closed the connection[\s\S]*exited with code 7[\s\S]*crashing on purpose/);
    // Well under the 2 s a transport waits at most: the exit ends the wait.
    expect(Date.now() - start).toBeLessThan(1_500);
    await disposeCrashed(worker);
  });

  it('waits for stderr a child of the server writes after the server exited', async () => {
    const { remote, worker, handle } = await crashing('late-child');
    await expect(remote.observe!(handle, {}, call())).rejects.toThrow(/exited with code 7[\s\S]*toy server child: late line/);
    await disposeCrashed(worker);
  });

  it('fails a request of a server that closed its stdout and keeps running', async () => {
    const { remote, worker, handle } = await crashing('stays-up');
    const start = Date.now();
    await expect(remote.observe!(handle, {}, call())).rejects.toThrow(/closed the connection[\s\S]*stdout closed, staying/);
    // The 2 s cap, not the test timeout, ends the wait.
    expect(Date.now() - start).toBeGreaterThanOrEqual(1_900);
    expect(Date.now() - start).toBeLessThan(3_000);
    await disposeCrashed(worker);
  }, 10_000);

  it('names the signal that stopped a server mid-request, and its stderr', async () => {
    const { remote, worker, handle } = await crashing('signal');
    await expect(remote.observe!(handle, {}, call())).rejects.toThrow(/killed by SIGKILL[\s\S]*crashing on purpose/);
    await disposeCrashed(worker);
  });
});

describe('engine protocol over a socket', () => {
  it('drives a server listening on a TCP port, which outlives each connection', async () => {
    const local = defineEngine(toy());
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      void serveEngine(local, { input: socket, output: socket });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const remote = connectEngine({ manifest: describeEngine(local), transport: socketTransport({ host: '127.0.0.1', port }) });
    try {
      for (let cycle = 0; cycle < 2; cycle += 1) {
        const { worker, handle } = await opened(remote);
        await expect(remote.observe!(handle, {}, call())).resolves.toMatchObject({ root: ROOT, viewport: VIEWPORT });
        await worker.dispose(disposal());
      }
      expect(sockets).toHaveLength(2);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await expect(remote.start(startOptions())).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });
});

describe('engine protocol against a server written from the messages alone', () => {
  type Handler = (params: unknown) => Promise<unknown>;

  const handManifest = (methods: readonly EngineMethod[]): EngineManifest => ({ name: 'hand', version: '1', spiVersion: 2, platform: 'hand', methods: [...methods] });

  /** A server that speaks raw JSON-RPC, as one in another language would: no `serveEngine`, no engine handle. */
  function handWritten(methods: readonly EngineMethod[] = ['engine/observe', 'artifacts/screenshot'], overrides: Readonly<Record<string, Handler>> = {}) {
    const received: { method: string; params: unknown }[] = [];
    const stagingDirs: string[] = [];
    const servers: Connection[] = [];
    const transport: EngineTransport = {
      label: 'hand-written',
      async open() {
        const toServer = new PassThrough();
        const toClient = new PassThrough();
        const answer = (method: string, result: unknown): Handler => async (params) => {
          received.push({ method, params });
          return result;
        };
        const server: Connection = new Connection(
          { input: toServer, output: toClient },
          {
            requests: {
              initialize: async () => ({ protocolVersion: ENGINE_PROTOCOL_VERSION, manifest: handManifest(methods) }),
              shutdown: answer('shutdown', null),
              'lifecycle/start': async (params) => {
                received.push({ method: 'lifecycle/start', params });
                stagingDirs.push((params as { stagingDir: string }).stagingDir);
                return { worker: 'w1' };
              },
              'worker/open': answer('worker/open', null),
              'handle/dispose': answer('handle/dispose', null),
              'worker/dispose': answer('worker/dispose', null),
              'engine/observe': answer('engine/observe', { root: { ref: { id: 'root', revision: '' } }, viewport: { width: 1, height: 1 } }),
              'artifacts/screenshot': answer('artifacts/screenshot', { data: Buffer.from('png bytes').toString('base64'), mediaType: 'image/png' }),
              ...overrides,
            },
            notifications: { exit: () => server.close('exit') },
          },
        );
        servers.push(server);
        return {
          input: toClient,
          output: toServer,
          close: async () => {
            received.push({ method: 'transport closed', params: undefined });
            toServer.end();
          },
        };
      },
    };
    return { transport, received, stagingDirs, servers, methods: () => received.map((entry) => entry.method) };
  }

  it('speaks the lifecycle and an operation as the messages name them', async () => {
    const { transport, received, methods } = handWritten();
    const remote = connectEngine({ manifest: handManifest(['engine/observe', 'artifacts/screenshot']), transport });
    const worker = await remote.start({ ...startOptions(), worker: { device: 'a' } });
    const handle = await worker.open({ traced: true, signal: new AbortController().signal });
    expect(handle.id).toBe('h1');
    await remote.observe!(handle, { pixels: true }, call(undefined, { origin: 'agent' }));
    const bytes = await remote.artifacts!.screenshot(handle, {}, call());
    expect(Buffer.from(bytes).toString()).toBe('png bytes');
    await handle.dispose(disposal());
    await worker.dispose({ signal: new AbortController().signal, reuseSignal: new AbortController().signal });
    expect(methods()).toEqual(['lifecycle/start', 'worker/open', 'engine/observe', 'artifacts/screenshot', 'handle/dispose', 'worker/dispose', 'shutdown', 'transport closed']);
    const params = (method: string) => received.find((entry) => entry.method === method)?.params;
    expect(params('lifecycle/start')).toEqual({
      app: { declared: {} },
      projectRoot: process.cwd(),
      worker: { device: 'a' },
      headed: false,
      signal: { id: expect.any(Number) },
      stagingDir: expect.any(String),
    });
    expect(params('worker/open')).toEqual({ worker: 'w1', handle: 'h1', traced: true, signal: { id: expect.any(Number) } });
    expect(params('engine/observe')).toEqual({ handle: 'h1', options: { pixels: true }, call: { signal: { id: expect.any(Number) }, timeoutMs: 1000, origin: 'agent' } });
    expect(params('handle/dispose')).toEqual({ handle: 'h1', signal: { id: expect.any(Number) } });
    expect(params('worker/dispose')).toEqual({ worker: 'w1', signal: { id: expect.any(Number) }, reuseSignal: { id: expect.any(Number) } });
  });

  it('times out a handle and a worker whose server ignores its dispose signal, and closes the transport', async () => {
    const { transport, methods } = handWritten(['engine/observe'], { 'handle/dispose': () => new Promise(() => {}), 'worker/dispose': () => new Promise(() => {}) });
    const remote = connectEngine({ manifest: handManifest(['engine/observe']), transport });
    const { worker, handle } = await opened(remote);
    await expect(handle.dispose({ signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await expect(worker.dispose({ signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(methods()).toContain('transport closed');
  });

  it('refuses a server that speaks another protocol version', async () => {
    const { transport } = handWritten(['engine/observe'], {
      initialize: async () => ({ protocolVersion: 999, manifest: handManifest(['engine/observe']) }),
    });
    const remote = connectEngine({ manifest: handManifest(['engine/observe']), transport });
    await expect(remote.start(startOptions())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('protocol 999') });
  });

  it('rejects a request answered with a malformed error instead of throwing out of the stream', async () => {
    const input = new PassThrough();
    const connection = new Connection({ input, output: new PassThrough() });
    const pending = connection.request('engine/observe', {});
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, error: null });
    input.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await expect(pending).rejects.toMatchObject({ code: -32603, message: expect.stringContaining('malformed error') });
  });

  it('reads a message that arrives a byte at a time, and two that arrive in one chunk', async () => {
    const input = new PassThrough();
    const seen: unknown[] = [];
    const connection = new Connection({ input, output: new PassThrough() }, { notifications: { note: (params) => void seen.push(params) } });
    const frame = (params: unknown): Buffer => {
      const body = JSON.stringify({ jsonrpc: '2.0', method: 'note', params });
      return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    };
    for (const byte of frame('één')) input.write(Buffer.from([byte]));
    input.write(Buffer.concat([frame(2), frame(3)]));
    input.write(frame(4));
    await vi.waitFor(() => expect(seen).toEqual(['één', 2, 3, 4]));
    expect(connection.closed).toBeUndefined();
  });

  it('reports a malformed notification to the hook that opened the connection instead of crashing', async () => {
    const toClient = new PassThrough();
    const transport: EngineTransport = {
      label: 'malformed',
      async open() {
        const toServer = new PassThrough();
        const server: Connection = new Connection(
          { input: toServer, output: toClient },
          {
            requests: {
              initialize: async () => {
                server.notify('engine/notice');
                server.notify('engine/notice', { line: 'still here' });
                return { protocolVersion: ENGINE_PROTOCOL_VERSION, manifest: handManifest(['engine/observe']) };
              },
              'lifecycle/start': async () => ({ worker: 'w1' }),
              'worker/dispose': async () => null,
            },
          },
        );
        return { input: toClient, output: toServer, close: async () => void toServer.end() };
      },
    };
    const notices: string[] = [];
    const remote = connectEngine({ manifest: handManifest(['engine/observe']), transport });
    const worker = await remote.start(startOptions((line) => notices.push(line)));
    expect(notices).toEqual([expect.stringMatching(/^engine server malformed sent a malformed "engine\/notice" notification: /), 'still here']);
    await worker.dispose(disposal());
  });

  it('refuses a screenshot answer without base64 data named image/png', async () => {
    let answer: unknown;
    const { transport } = handWritten(undefined, { 'artifacts/screenshot': async () => answer });
    const remote = connectEngine({ manifest: handManifest(['engine/observe', 'artifacts/screenshot']), transport });
    const { worker, handle } = await opened(remote);
    const png = 'image/png';
    for (const refused of [null, 'cG5n', { path: 'screenshots/one.png' }, { data: 7, mediaType: png }, { data: 'cG5n' }, { data: 'cG5n', mediaType: 'image/jpeg' }, { data: 'cG5n!', mediaType: png }, { data: 'cG5', mediaType: png }]) {
      answer = refused;
      await expect(remote.artifacts!.screenshot(handle, {}, call()), JSON.stringify(refused)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    }
    answer = { data: 'cG5n', mediaType: png };
    await expect(remote.artifacts!.screenshot(handle, {}, call())).resolves.toEqual(new Uint8Array(Buffer.from('png')));
    await worker.dispose(disposal());
  });

  it('sends storage as base64 and refuses a storage answer without base64 data', async () => {
    let answer: unknown;
    const methods = ['engine/observe', 'storage/get', 'storage/set'] as const;
    const { transport, received } = handWritten(methods, {
      'storage/get': async () => answer,
      'storage/set': async (params) => {
        received.push({ method: 'storage/set', params });
        return null;
      },
    });
    const remote = connectEngine({ manifest: handManifest(methods), transport });
    const { worker, handle } = await opened(remote);
    await remote.storage!.set(handle, { data: new Uint8Array([7, 0]), expiresAt: '2027-01-01T00:00:00.000Z' }, call());
    expect(received.find((entry) => entry.method === 'storage/set')?.params).toMatchObject({ handle: 'h1', storage: { data: 'BwA=', expiresAt: '2027-01-01T00:00:00.000Z' } });
    answer = { data: 'AAE=' };
    await expect(remote.storage!.get(handle, call())).resolves.toEqual({ data: new Uint8Array([0, 1]) });
    // Malformed base64 too: Node would decode it, skipping what it cannot read, into other bytes.
    for (const refused of [null, 'AAE=', { data: 7 }, { data: 'AAE=', expiresAt: 5 }, { data: 'A?E=' }, { data: 'AAE' }, { data: 'AA=E' }]) {
      answer = refused;
      await expect(remote.storage!.get(handle, call()), JSON.stringify(refused)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    }
    await worker.dispose(disposal());
  });

  it('hands over a server\'s video files and links, and refuses a file outside the worker\'s staging directory or an answer that is not segments', async () => {
    const methods = ['engine/observe', 'artifacts/screenshot', 'artifacts/startVideo', 'artifacts/stopVideo'] as const;
    const startedAt = '2026-01-01T00:00:00.000Z';
    let answer: unknown;
    const { transport, stagingDirs } = handWritten(methods, { 'artifacts/startVideo': async () => null, 'artifacts/stopVideo': async () => answer });
    const remote = connectEngine({ manifest: handManifest(methods), transport });
    const { worker, handle } = await opened(remote);
    const stagingDir = stagingDirs[0]!;
    const video = path.join(stagingDir, 'one.webm');
    writeFileSync(video, 'webm bytes');
    const outside = mkdtempSync(path.join(tmpdir(), 'e2e-protocol-'));
    const elsewhere = path.join(outside, 'elsewhere.webm');
    writeFileSync(elsewhere, 'webm bytes');
    const link = path.join(stagingDir, 'link.webm');
    symlinkSync(elsewhere, link);

    await remote.artifacts!.startVideo!(handle, call());
    answer = [
      { path: video, startedAt: '2026-01-01T01:00:00+01:00', extra: 'dropped' },
      { url: 'https://videos.example/1', mediaType: 'video/mp4', startedAt },
    ];
    await expect(remote.artifacts!.stopVideo!(handle, call())).resolves.toEqual([
      { path: realpathSync(video), startedAt },
      { url: 'https://videos.example/1', mediaType: 'video/mp4', startedAt },
    ]);
    for (const refused of [
      [{ path: elsewhere, startedAt }],
      [{ path: link, startedAt }],
      [{ path: path.join(stagingDir, '..', path.basename(outside), 'elsewhere.webm'), startedAt }],
      [{ path: 'one.webm', startedAt }],
      [{ path: path.join(stagingDir, 'missing.webm'), startedAt }],
      [{ path: stagingDir, startedAt }],
      [{ path: '', startedAt }],
      { path: video, startedAt },
      [{ path: video }],
      [{ path: video, startedAt: 'not a time' }],
      [{ url: 'https://videos.example/1', startedAt }],
      [{ url: 'https://videos.example/1', mediaType: ' ', startedAt }],
    ]) {
      answer = refused;
      await expect(remote.artifacts!.stopVideo!(handle, call()), JSON.stringify(refused)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    }
    await worker.dispose(disposal());
    expect(existsSync(stagingDir)).toBe(false);
    rmSync(outside, { recursive: true, force: true });
  });

  it('drops a download a server reports outside the worker\'s staging directory, a link out of it included', async () => {
    const { transport, stagingDirs, servers } = handWritten(['engine/observe']);
    const remote = connectEngine({ manifest: handManifest(['engine/observe']), transport });
    const notices: string[] = [];
    const events: EngineEvent[] = [];
    const worker = await remote.start(startOptions((line) => notices.push(line)));
    await worker.open({ signal: new AbortController().signal, onEvent: (event) => events.push(event) });
    const stagingDir = stagingDirs[0]!;
    const outside = mkdtempSync(path.join(tmpdir(), 'e2e-protocol-'));
    const elsewhere = path.join(outside, 'secrets.csv');
    writeFileSync(elsewhere, 'a,b');
    const link = path.join(stagingDir, 'link.csv');
    symlinkSync(elsewhere, link);
    const staged = path.join(stagingDir, 'report.csv');
    writeFileSync(staged, 'c,d');
    for (const file of [elsewhere, link, 'report.csv', staged]) {
      servers[0]!.notify('handle/event', { handle: 'h1', event: { type: 'download', path: file, suggestedFilename: 'report.csv' } });
    }
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await vi.waitFor(() => expect(notices).toHaveLength(3));
    expect(events).toEqual([{ type: 'download', path: realpathSync(staged), suggestedFilename: 'report.csv' }]);
    for (const [index, file] of [elsewhere, link, 'report.csv'].entries()) {
      expect(notices[index]).toContain(`reported a download outside the worker's staging directory, dropped: ${JSON.stringify(file)}`);
    }
    expect(readFileSync(elsewhere, 'utf8')).toBe('a,b');
    await worker.dispose(disposal());
    rmSync(outside, { recursive: true, force: true });
  });
});
