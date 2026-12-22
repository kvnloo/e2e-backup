import type { EngineCall, EngineFrame } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveOptions } from '../../src/options.ts';
import { DesktopSurface } from '../../src/surface.ts';
import { failure, fakeDriver, killSpawned, snapshotAnswer, type Answer, type Scenario } from '../helpers/fake-driver.ts';

const signal = new AbortController().signal;
const surfaces: DesktopSurface[] = [];

afterEach(async () => {
  for (const surface of surfaces.splice(0)) await surface.dispose(signal, 2_000).catch(() => undefined);
  killSpawned();
});

const operation = (timeoutMs = 10_000): EngineCall => ({ signal, timeoutMs, origin: 'test' });
const ok = (data: unknown): Answer => ({ ok: true, data });
const testId = (value: string) => ({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }) as const;

type Window = Record<string, unknown> & { readonly id: string };

const MAIN: Window = { id: '101', title: 'Main', is_focused: true, bounds: { x: 100, y: 100, width: 400, height: 300 } };
const PANEL: Window = { id: '102', title: 'Panel', bounds: { x: 600, y: 100, width: 300, height: 200 } };

async function launched(initial: readonly Window[], extra: Scenario = {}) {
  const app = { open: initial };
  const fake = fakeDriver({
    listWindows: [(driver) => ok(app.open.map((window) => ({ pid: driver.pid, ...window })))],
    snapshot: [(_driver, args) => JSON.parse(JSON.stringify(snapshotAnswer('macos/appkit-form')).replaceAll('w-8032', (args[0] as { windowId: string }).windowId)) as Answer],
    ...extra,
  });
  const surface = new DesktopSurface(resolveOptions({ settle: false }), 'macos', () => fake);
  surfaces.push(surface);
  await surface.start({ projectRoot: process.cwd(), app: { bundleId: 'dev.e2e.spike.form' }, env: {}, headed: false, signal, onEvent: () => undefined });
  await surface.openApp(operation(), true);
  return { surface, fake, app };
}

describe('DesktopSurface: live frames', () => {
  it('streams the active window as JPEG frames and follows the window brought forward, leaving refs and the chosen window alone', async () => {
    const { surface, fake, app } = await launched([MAIN, PANEL]);
    const [username] = await surface.locate(testId('username'), operation());
    const reads = fake.of('snapshot').length;
    const frames: EngineFrame[] = [];
    await surface.startFrames({ onFrame: (frame) => frames.push(frame), maxFps: 15, maxLongSide: 800 }, operation());
    expect(fake.streamedWindows()).toEqual(['101']);
    expect(fake.of('startFrameStream')[0]?.args[0]).toMatchObject({ windowId: '101', maxFps: 15, maxLongSide: 800 });
    fake.pushFrame('101');
    expect(frames).toEqual([{ data: expect.any(Uint8Array), mediaType: 'image/jpeg', width: 400, height: 300, scale: 2, timestamp: expect.any(Number) }]);
    expect([...frames[0]!.data.subarray(0, 2)]).toEqual([0xff, 0xd8]);

    app.open = [{ ...MAIN, is_focused: false }, { ...PANEL, is_focused: true }];
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual(['102']), { timeout: 3_000 });
    await surface.activateWindow('101', operation());
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual(['101']), { timeout: 1_000 });

    expect(fake.of('snapshot')).toHaveLength(reads);
    expect((await surface.screens(operation())).activeId).toBe('101');
    await surface.perform(username!.ref, { kind: 'tap' }, operation());
    expect(fake.acted()).toEqual(['click']);

    const lingering = [...fake.frameStreams.values()];
    await surface.stopFrames(operation());
    expect(fake.streamedWindows()).toEqual([]);
    const seen = frames.length;
    for (const stream of lingering) stream.onFrame({ data: Buffer.from([0xff, 0xd8]), width: 400, height: 300, scale: 2, timestamp: Date.now() });
    expect(frames).toHaveLength(seen);
  });

  it('runs one switch at a time: a window brought forward again while a switch stops the old stream never starts a second stream', async () => {
    let answer = (): void => undefined;
    const late = new Promise<void>((resolve) => (answer = resolve));
    const { surface, fake } = await launched([MAIN, PANEL], { stopFrameStream: [{ ...ok({}), until: late }, ok({})] });
    await surface.startFrames({ onFrame: () => undefined }, operation());
    await surface.activateWindow('102', operation());
    await vi.waitFor(() => expect(fake.of('stopFrameStream')).toHaveLength(1), { timeout: 1_000 });
    await surface.activateWindow('102', operation());
    await new Promise((resolve) => setTimeout(resolve, 0));
    answer();
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual(['102']), { timeout: 1_000 });
    await surface.stopFrames(operation());
    expect(fake.streamedWindows()).toEqual([]);
    expect(fake.of('startFrameStream').map((call) => (call.args[0] as { windowId: string }).windowId)).toEqual(['101', '102']);
  });

  it('stops a stream whose start answers after a stop ran out of time waiting for it', async () => {
    let answer = (): void => undefined;
    const late = new Promise<void>((resolve) => (answer = resolve));
    const { surface, fake } = await launched([MAIN], { startFrameStream: [{ ...ok({ stream_id: 42 }), until: late }] });
    const starting = surface.startFrames({ onFrame: () => undefined }, operation()).catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(fake.of('startFrameStream')).toHaveLength(1), { timeout: 1_000 });
    await expect(surface.stopFrames(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await expect(starting).resolves.toMatchObject({ code: expect.any(String) });
    answer();
    await vi.waitFor(() => expect(fake.of('stopFrameStream').map((call) => call.args[0])).toEqual([42]), { timeout: 1_000 });
    expect(fake.streamedWindows()).toEqual([]);
  });

  it('fails a start the driver refuses, and stops a start that answered after its call gave up', async () => {
    let answer = (): void => undefined;
    const late = new Promise<void>((resolve) => (answer = resolve));
    const { surface, fake } = await launched([MAIN], {
      startFrameStream: [failure('PERM_DENIED', 'not_delivered', 'streaming needs Screen Recording permission'), { ...ok({ stream_id: 42 }), until: late }],
    });
    await expect(surface.startFrames({ onFrame: () => undefined }, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('Screen Recording') });
    await surface.stopFrames(operation());
    expect(fake.of('stopFrameStream')).toHaveLength(0);

    await expect(surface.startFrames({ onFrame: () => undefined }, operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const stopped = surface.stopFrames(operation());
    answer();
    await stopped;
    expect(fake.of('stopFrameStream').map((call) => call.args[0])).toEqual([42]);
    expect(fake.streamedWindows()).toEqual([]);
  });

  it('restarts a stream the window server stops, and reports it to onError when it stops again before a frame or cannot restart', async () => {
    const { surface, fake } = await launched([MAIN], {
      startFrameStream: [ok({ stream_id: 1 }), ok({ stream_id: 2 }), ok({ stream_id: 3 }), failure('PERM_DENIED', 'not_delivered', 'streaming needs Screen Recording permission')],
    });
    const errors: unknown[] = [];
    const frames: EngineFrame[] = [];
    await surface.startFrames({ onFrame: (frame) => frames.push(frame), onError: (cause) => errors.push(cause) }, operation());

    fake.failStream('101', 'the window server stopped the frame stream: the window closed');
    await vi.waitFor(() => expect(fake.of('startFrameStream')).toHaveLength(2), { timeout: 1_000 });
    await vi.waitFor(() => expect(fake.frameStreams.has(2)).toBe(true), { timeout: 1_000 });
    expect(fake.of('stopFrameStream').map((call) => call.args[0])).toEqual([1]);
    fake.failStream('101', 'the window server stopped the frame stream: stopped again');
    await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 1_000 });
    expect(errors[0]).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('stopped again') });
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual([]), { timeout: 1_000 });
    await surface.stopFrames(operation());

    errors.length = 0;
    await surface.startFrames({ onFrame: (frame) => frames.push(frame), onError: (cause) => errors.push(cause) }, operation());
    fake.pushFrame('101');
    expect(frames).toHaveLength(1);
    fake.failStream('101', 'the window server stopped the frame stream: permission revoked');
    await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 3_000 });
    expect(errors[0]).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('Screen Recording') });
    expect(fake.streamedWindows()).toEqual([]);
    await surface.stopFrames(operation());
    expect(fake.of('startFrameStream')).toHaveLength(4);
  });

  it('stops streaming when the app quits, streams the app opened again, and stops when the handle closes', async () => {
    const { surface, fake } = await launched([MAIN]);
    await surface.startFrames({ onFrame: () => undefined }, operation());
    expect(fake.streamedWindows()).toEqual(['101']);
    await surface.closeApp(signal, 10_000);
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual([]), { timeout: 1_000 });
    await surface.openApp(operation(), true);
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual(['101']), { timeout: 1_000 });
    await surface.close(signal, 10_000);
    expect(fake.streamedWindows()).toEqual([]);
  });

  it('survives a window-server stop during a normal window close even if the closing window briefly fails with WINDOW_NOT_FOUND', async () => {
    const { surface, fake, app } = await launched([MAIN], {
      startFrameStream: [
        ok({ stream_id: 1 }),
        failure('WINDOW_NOT_FOUND', 'not_delivered', 'window 101 is closing'),
        ok({ stream_id: 2 }),
      ],
    });
    const errors: unknown[] = [];
    const clears: number[] = [];
    await surface.startFrames(
      {
        onFrame: () => undefined,
        onClear: () => clears.push(1),
        onError: (cause) => errors.push(cause),
      },
      operation(),
    );

    fake.failStream('101', 'the window server stopped the frame stream: the window closed');
    await vi.waitFor(() => expect(fake.of('startFrameStream')).toHaveLength(2), { timeout: 1_000 });
    app.open = [];
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual([]), { timeout: 1_000 });
    expect(errors).toEqual([]);

    app.open = [{ ...PANEL, is_focused: true }];
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual(['102']), { timeout: 1_500 });
    app.open = [];
    fake.failStream('102', 'the window server stopped the frame stream: the window closed');
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual([]), { timeout: 1_000 });
    expect(errors).toEqual([]);
    expect(clears.length).toBeGreaterThanOrEqual(1);
    await surface.stopFrames(operation());
  });
});
