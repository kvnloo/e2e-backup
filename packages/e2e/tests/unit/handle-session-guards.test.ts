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
import type { SessionEvent } from '@e2e-dev/core/lib/engine/session';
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
    await expect(session.app.back(OP)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(session.app.reset(OP)).resolves.toBeUndefined();
    expect(reset).toEqual(['reset']);
  });
});

describe('HandleSession open state', () => {
  it('counts the app open while an open runs, so a call alongside reaches it, and closed again when that open fails', async () => {
    const pending: { resolve: () => void; reject: (cause: Error) => void }[] = [];
    const back: string[] = [];
    const engine = defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: async () => ({
        open: async () => ({
          navigate: () => new Promise<void>((resolve, reject) => void pending.push({ resolve, reject })),
          back: async () => void back.push('back'),
          dispose: noop,
        }),
        dispose: noop,
      }),
    });
    const session = await openEngineSession(engine, { targetName: 'toy', appOpen: false });
    await expect(session.app.back(OP)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const failing = session.app.open('https://example.test/', OP);
    await session.app.back(OP);
    expect(back).toEqual(['back']);
    pending[0]!.reject(new Error('refused'));
    await expect(failing).rejects.toBeDefined();
    await expect(session.app.back(OP)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const opening = session.app.open('https://example.test/', OP);
    pending[1]!.resolve();
    await opening;
    await session.app.back(OP);
    expect(back).toEqual(['back', 'back']);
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
