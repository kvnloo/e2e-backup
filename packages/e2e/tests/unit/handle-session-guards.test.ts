/**
 * What the handle session holds an opened handle to at its seam: a
 * half-declared capability fails at open, storage outlives the handle, and a
 * program's `onEvent` hears every event redacted and never fails the engine.
 */

import { mkdtempSync, openAsBlob, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { defineEngine, type EngineCall, type EngineEvent, type EngineSessionHandle } from '@e2e-dev/core/lib/engine/index';
import { createHandleSession, type SessionEvent } from '@e2e-dev/core/lib/engine/session';
import { openEngineSession } from '../helpers/engine-session.ts';

const OP: EngineCall = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' };
const noop = async (): Promise<void> => undefined;

/** A session over a handle with `members`, opened by an engine that disposes it into `disposed`. */
function openOver(members: Omit<EngineSessionHandle, 'dispose'>, disposed: string[] = []) {
  const engine = defineEngine({
    name: 'toy',
    version: '1.0.0',
    platform: 'toy',
    start: async () => ({ open: async () => ({ ...members, dispose: async () => void disposed.push('handle') }), dispose: noop }),
  });
  return openEngineSession(engine, { targetName: 'toy' });
}

describe('HandleSession.open refuses a half-declared handle', () => {
  it.each([
    ['perform without actions', { perform: noop }, 'must declare perform and actions together'],
    ['actions without perform', { actions: { kinds: ['tap'] } }, 'must declare perform and actions together'],
    ['perform with no action kinds', { perform: noop, actions: { kinds: [] } }, 'must give perform with a non-empty actions.kinds'],
    ['performAt without pointerActions', { performAt: noop }, 'must declare performAt and pointerActions together'],
    ['pointerActions with no kinds', { performAt: noop, pointerActions: { kinds: [] } }, 'must give performAt with a non-empty pointerActions.kinds'],
    ['keyboard without press', { keyboard: { type: noop } }, 'declares keyboard without keyboard.press()'],
    ['screens without close', { screens: { list: async () => [], focus: noop } }, 'declares screens without screens.close()'],
    ['screens without observe', { screens: { list: async () => [], focus: noop, close: noop } }, 'declares screens without observe'],
    ['storage without set', { storage: { get: async () => ({ data: new Blob([]) }) } }, 'declares storage without storage.set()'],
    ['artifacts without screenshot', { artifacts: {} }, 'declares artifacts without artifacts.screenshot()'],
    ['startVideo without stopVideo', { artifacts: { screenshot: async () => new Blob([]), startVideo: noop } }, 'must declare artifacts.startVideo and stopVideo together'],
    ['a null keyboard', { keyboard: null }, 'declares keyboard as null, not an object'],
    ['a null screens', { screens: null }, 'declares screens as null, not an object'],
    ['a null storage', { storage: null }, 'declares storage as null, not an object'],
    ['a null artifacts', { artifacts: null }, 'declares artifacts as null, not an object'],
    ['a null actions beside perform', { perform: noop, actions: null }, 'declares actions as null, not an object'],
    ['a string pointerActions', { performAt: noop, pointerActions: 'tap' }, 'declares pointerActions as string, not an object'],
    ['an unknown action kind', { perform: noop, actions: { kinds: ['tap', 'teleport'] } }, 'declares actions.kinds with an unknown kind "teleport"'],
    ['a non-string action kind', { perform: noop, actions: { kinds: [7] } }, 'declares actions.kinds with an unknown kind of type number'],
    ['an undefined action kind', { perform: noop, actions: { kinds: ['tap', undefined] } }, 'declares actions.kinds with an unknown kind of type undefined'],
    ['a sparse actions.kinds array', { perform: noop, actions: { kinds: Object.assign([] as unknown[], { 1: 'tap' }) } }, 'declares actions.kinds with an unknown kind of type undefined'],
    ['an unknown pointer action kind', { performAt: noop, pointerActions: { kinds: ['tap', 'pinch'] } }, 'declares pointerActions.kinds with an unknown kind "pinch"'],
    ['a startVideo that is not a function', { artifacts: { screenshot: async () => new Blob([]), startVideo: true, stopVideo: async () => [] } }, 'must give artifacts.startVideo and stopVideo as functions'],
    ['a stopVideo that is not a function', { artifacts: { screenshot: async () => new Blob([]), startVideo: noop, stopVideo: 'stop' } }, 'must give artifacts.startVideo and stopVideo as functions'],
    ['measureViewportIntersection without locate', { measureViewportIntersection: async () => ({ intersects: true }) }, 'declares measureViewportIntersection without locate'],
    ['a measureViewportIntersection that is not a function', { locate: async () => [], measureViewportIntersection: true }, 'declares measureViewportIntersection as a non-function'],
  ] as const)('%s', async (_name, members, problem) => {
    const disposed: string[] = [];
    await expect(openOver(members as never, disposed)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: `engine toy opened a handle that ${problem}` });
    expect(disposed).toEqual(['handle']);
  });

  it('disposes a handle whose members throw when read, and refuses it', async () => {
    const disposed: string[] = [];
    const handle = Object.defineProperty({ dispose: async () => void disposed.push('handle') }, 'keyboard', { get: () => { throw new Error('getter exploded'); } });
    const engine = defineEngine({ name: 'toy', version: '1.0.0', platform: 'toy', start: async () => ({ open: async () => handle, dispose: noop }) });
    await expect(openEngineSession(engine, { targetName: 'toy' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'engine toy opened a handle that could not be read: getter exploded' });
    expect(disposed).toEqual(['handle']);
  });

  it('opens a handle whose groups are whole', async () => {
    const session = await openOver({
      perform: noop,
      actions: { kinds: ['tap'] },
      keyboard: { type: noop, press: noop },
      storage: { get: async () => ({ data: new Blob(['x']) }), set: noop },
      artifacts: { screenshot: async () => new Blob(['png']), startVideo: noop, stopVideo: async () => [] },
    });
    expect(session.actions).toEqual(new Set(['tap']));
    expect(session.captureState).toBeDefined();
    expect(session.artifacts.startVideo).toBeDefined();
  });
});

describe('HandleSession operations', () => {
  it('runs a member that answers undefined rather than a promise, and refuses only a member the handle lacks', async () => {
    const reset: string[] = [];
    const session = await openOver({ reset: ((): undefined => void reset.push('reset')) as never });
    await expect(session.app.reset(OP)).resolves.toBeUndefined();
    expect(reset).toEqual(['reset']);
    await expect(session.app.back(OP)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('holds a style read to the allowlist before the engine sees it', async () => {
    const asked: unknown[] = [];
    const session = await openOver({
      locate: async () => [],
      readStyle: async (_ref, properties) => {
        asked.push(properties);
        return { color: 'red' };
      },
    });
    const ref = { id: 'n1', revision: 'l1' };
    await expect(session.readStyle(ref, ['content'] as never, OP)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(session.readStyle(ref, [], OP)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(asked).toEqual([]);
    await expect(session.readStyle(ref, ['color', 'color'], OP)).resolves.toEqual({ color: 'red' });
    expect(asked).toEqual([['color']]);
  });
});

describe('HandleSession.close', () => {
  /** A session over a handle whose dispose waits for `release`, counting its disposes and its `back` calls. */
  async function openHeld() {
    const counts = { disposed: 0, back: 0 };
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const engine = defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: async () => ({
        open: async () => ({
          back: async () => void (counts.back += 1),
          dispose: async () => {
            counts.disposed += 1;
            await released;
          },
        }),
        dispose: noop,
      }),
    });
    const session = await openEngineSession(engine, { targetName: 'toy' });
    return { session, counts, release };
  }

  it('makes a close during a close wait for the first disposal, and disposes the handle once', async () => {
    const { session, counts, release } = await openHeld();
    const settled: string[] = [];
    const first = session.close(OP).then(() => void settled.push('first'));
    const second = session.close(OP).then(() => void settled.push('second'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(settled).toEqual(['first', 'second']);
    expect(counts.disposed).toBe(1);
    await session.close(OP);
    expect(counts.disposed).toBe(1);
  });

  it('refuses an operation while the handle closes and after, never reaching the handle', async () => {
    const { session, counts, release } = await openHeld();
    await session.app.back(OP);
    expect(counts.back).toBe(1);
    const closing = session.close(OP);
    await expect(session.app.back(OP)).rejects.toMatchObject({ code: 'INVALID_STATE', retryable: false });
    release();
    await closing;
    await expect(session.app.back(OP)).rejects.toMatchObject({ code: 'INVALID_STATE', retryable: false });
    expect(counts.back).toBe(1);
  });

  it('refuses open() after close() without invoking worker.open(), and fails open() if closed during info()', async () => {
    const engine = defineEngine({ name: 'toy', version: '1.0.0', platform: 'toy', start: async () => ({ open: async () => ({ dispose: noop }), dispose: noop }) });
    let opens = 0;
    const closedFirst = createHandleSession({ engine, targetName: 'toy', artifactsDir: tmpdir() });
    await closedFirst.session.close(OP);
    await expect(
      closedFirst.open(
        {
          open: async () => {
            opens += 1;
            return { dispose: noop };
          },
          dispose: noop,
        },
        { signal: OP.signal },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', retryable: false });
    expect(opens).toBe(0);

    let releaseInfo!: () => void;
    let disposed = 0;
    const closedDuringInfo = createHandleSession({ engine, targetName: 'toy', artifactsDir: tmpdir() });
    const opening = closedDuringInfo.open(
      {
        open: async () => ({
          info: () => new Promise<Readonly<Record<string, string>>>((resolve) => {
            releaseInfo = () => resolve({ browser: 'toy' });
          }),
          dispose: async () => void (disposed += 1),
        }),
        dispose: noop,
      },
      { signal: OP.signal },
    );
    await new Promise((resolve) => setImmediate(resolve));
    const closing = closedDuringInfo.session.close(OP);
    releaseInfo();
    await closing;
    await expect(opening).rejects.toMatchObject({ code: 'INVALID_STATE', retryable: false });
    expect(disposed).toBe(1);
  });
});

describe('HandleSession.captureState', () => {
  it('reads a file-backed storage blob into memory, so it stays readable once the engine deletes the file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-storage-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'state.bin');
    writeFileSync(file, 'cookies');
    const session = await openOver({ storage: { get: async () => ({ data: await openAsBlob(file, { type: 'application/octet-stream' }), expiresAt: '2030-01-01T00:00:00Z' }), set: noop } });
    const state = await session.captureState!(OP);
    rmSync(file);
    expect(await state.data.text()).toBe('cookies');
    expect(state).toMatchObject({ expiresAt: '2030-01-01T00:00:00Z', data: expect.objectContaining({ type: 'application/octet-stream' }) });
  });
});

describe('HandleSession onEvent', () => {
  const SECRET = 'hunter22-secret';
  const redact = (text: string): string => text.replaceAll(SECRET, '<secret>');

  /** Opens a session whose engine reports `events` on open, heard by `onEvent`. */
  async function hearing(events: readonly EngineEvent[], onEvent: (event: SessionEvent) => void): Promise<void> {
    const engine = defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: async () => ({
        open: async (options) => {
          for (const event of events) options.onEvent?.(event);
          return { dispose: noop };
        },
        dispose: noop,
      }),
    });
    await openEngineSession(engine, { onEvent, redact });
  }

  it('hears every text an event carries redacted, an error\'s message and stack among them', async () => {
    const heard: SessionEvent[] = [];
    const failure = Object.assign(new Error(`route handler saw ${SECRET}`), { code: `CODE_${SECRET}` });
    await hearing([
      { type: 'notice', message: `notice ${SECRET}` },
      { type: 'console', level: 'info', text: `console ${SECRET}` },
      { type: 'pageError', text: `page ${SECRET}` },
      { type: 'network', method: 'GET', url: `https://u:${SECRET}@app.test/`, error: `net ${SECRET}` },
      { type: 'system', level: 'error', text: `system ${SECRET}` },
      { type: 'navigation', line: `navigated to /?t=${SECRET}` },
      { type: 'error', error: failure },
      { type: 'error', error: `plain ${SECRET}` },
    ], (event) => heard.push(event));
    expect(JSON.stringify(heard)).not.toContain(SECRET);
    const errors = heard.flatMap((event) => (event.type === 'error' ? [event.error] : []));
    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0]).toMatchObject({ message: 'route handler saw <secret>', code: 'CODE_<secret>' });
    expect((errors[0] as Error).stack).not.toContain(SECRET);
    expect(errors[1]).toBe('plain <secret>');
    expect(heard.map((event) => event.type)).toEqual(['notice', 'console', 'pageError', 'network', 'system', 'navigation', 'error', 'error']);
  });

  it('hears an error\'s details and nested fields redacted, never the engine\'s objects', async () => {
    const heard: SessionEvent[] = [];
    const details = { locator: 'getByRole(textbox)', observed: `value ${SECRET}`, matches: 1 };
    const failure = Object.assign(new Error('assertion failed'), {
      details,
      context: { attempts: [`first ${SECRET}`, { note: SECRET }], when: new Date(0) },
      inner: new Error(`inner ${SECRET}`),
    });
    await hearing([{ type: 'error', error: failure }], (event) => heard.push(event));
    const [event] = heard;
    const error = event?.type === 'error' ? (event.error as typeof failure) : undefined;
    expect(error?.details).toEqual({ locator: 'getByRole(textbox)', observed: 'value <secret>', matches: 1 });
    expect(error?.details).not.toBe(details);
    expect(error?.context).toEqual({ attempts: ['first <secret>', { note: '<secret>' }] });
    expect(error?.inner).toMatchObject({ message: 'inner <secret>' });
    expect(details.observed).toBe(`value ${SECRET}`);
  });

  it('ignores a listener that throws or rejects, with no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    onTestFinished(() => void process.off('unhandledRejection', record));
    await hearing([{ type: 'console', level: 'info', text: 'one' }], async () => {
      throw new Error('async listener bug');
    });
    await hearing([{ type: 'console', level: 'info', text: 'two' }], () => {
      throw new Error('sync listener bug');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
  });
});
