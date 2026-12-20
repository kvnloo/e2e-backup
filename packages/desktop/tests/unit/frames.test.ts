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

/** A surface with a scripted app launched, whose windows a test changes through `app.open`. */
async function launched(initial: readonly Window[], extra: Scenario = {}) {
  const app = { open: initial };
  const fake = fakeDriver({
    listWindows: [(driver) => ok(app.open.map((window) => ({ pid: driver.pid, ...window })))],
    snapshot: [(_driver, args) => JSON.parse(JSON.stringify(snapshotAnswer('macos/appkit-form')).replaceAll('w-8032', (args[0] as { windowId: string }).windowId)) as Answer],
    ...extra,
  });
  const surface = new DesktopSurface(resolveOptions({ settle: false }), 'macos', () => fake);
  surfaces.push(surface);
  await surface.start({ projectRoot: process.cwd(), app: { declared: { bundleId: 'dev.e2e.spike.form' } }, env: {}, headed: false, signal, onEvent: () => undefined });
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

    // The app moves its focus on its own: the next lookup follows it.
    app.open = [{ ...MAIN, is_focused: false }, { ...PANEL, is_focused: true }];
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual(['102']), { timeout: 3_000 });
    // A test makes a window active: the stream follows at once.
    await surface.activateWindow('101', operation());
    await vi.waitFor(() => expect(fake.streamedWindows()).toEqual(['101']), { timeout: 1_000 });

    // The stream read no tree, and changed none of what the test reads and acts through.
    expect(fake.of('snapshot')).toHaveLength(reads);
    expect((await surface.screens(operation())).activeId).toBe('101');
    await surface.perform(username!.ref, { kind: 'tap' }, operation());
    expect(fake.acted()).toEqual(['click']);

    const lingering = [...fake.frameStreams.values()];
    await surface.stopFrames(operation());
    expect(fake.streamedWindows()).toEqual([]);
    const seen = frames.length;
    // A frame the driver had queued before the stop answered never reaches the test.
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
    // Brought forward again while the switch to 102 still waits for the stream of 101 to stop.
    await surface.activateWindow('102', operation());
    // Timers of one delay fire in order: this one fires after the lookup the refresh scheduled has run.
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
});
