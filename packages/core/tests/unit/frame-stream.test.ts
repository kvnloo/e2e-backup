/**
 * `screen.stream.frames()` over a handle session: one engine capture shared
 * by every reader, started on the first read and stopped in the background
 * once no reader holds it, latest-wins under a slow reader, and every stream
 * ended by its signal, the attempt, or the session's close, whose dispose
 * waits for the capture to stop.
 */

import { tmpdir } from 'node:os';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Engine, EngineFrame, EngineRuntime, EngineSessionHandle } from '../../src/engine/index.ts';
import { createHandleSession } from '../../src/engine/session.ts';
import type { TargetSession } from '../../src/engine/surface.ts';
import { screenStream } from '../../src/run/frame-stream.ts';
import type { ScreenFrame, ScreenStream } from '../../src/types.ts';

const CLOSE = { origin: 'test', signal: new AbortController().signal, timeoutMs: 2_000 } as const;

/** A frame whose timestamp names it. */
function frame(n: number): EngineFrame {
  return { data: new Uint8Array([n]), mediaType: 'image/jpeg', width: 4, height: 2, timestamp: n };
}

/** An engine handle that captures frames the test pushes, and what it was asked to do. */
function capturingHandle(stop: () => Promise<void> = async () => undefined, start: () => Promise<void> = async () => undefined) {
  const events: string[] = [];
  const state: {
    push: ((frame: EngineFrame) => void) | undefined;
    clear: (() => void) | undefined;
    fail: ((cause: unknown) => void) | undefined;
    starts: number;
    stops: number;
    bounds: unknown[];
  } = { push: undefined, clear: undefined, fail: undefined, starts: 0, stops: 0, bounds: [] };
  const handle: EngineSessionHandle = {
    startFrames: async (options) => {
      events.push('start');
      state.bounds.push({ maxFps: options.maxFps, maxLongSide: options.maxLongSide });
      await start();
      state.starts += 1;
      state.push = options.onFrame;
      state.clear = options.onClear;
      state.fail = options.onError;
    },
    stopFrames: async () => {
      events.push('stop');
      await stop();
      state.stops += 1;
      state.push = undefined;
      events.push('stopped');
    },
    dispose: async () => void events.push('dispose'),
  };
  return { handle, events, state };
}

/** An open session over `handle`, its `screen.stream`, and the attempt end that closes its streams. */
async function openStream(handle: EngineSessionHandle): Promise<{ session: TargetSession; stream: ScreenStream; endAttempt: () => void }> {
  const engine = { name: 'toy', version: '1.0.0', platform: 'toy' } as Engine;
  const { session, open } = createHandleSession({ engine, targetName: 'toy', artifactsDir: tmpdir() });
  const runtime = { launch: async () => handle, dispose: async () => undefined } as unknown as EngineRuntime;
  await open(runtime, { signal: new AbortController().signal });
  onTestFinished(() => session.close(CLOSE));
  const attempt = new AbortController();
  return { session, stream: screenStream(session, 'toy', attempt.signal), endAttempt: () => attempt.abort() };
}

/** Waits until the engine capture runs, and returns its push. */
async function running(state: { readonly push: ((frame: EngineFrame) => void) | undefined }): Promise<(frame: EngineFrame) => void> {
  await vi.waitFor(() => expect(state.push).toBeDefined());
  return state.push!;
}

describe('screen.stream.frames', () => {
  it('refuses at once an engine without live frames and options it cannot honor', async () => {
    const { stream: plain } = await openStream({ dispose: async () => undefined });
    expect(() => plain.frames()).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));

    const { stream } = await openStream(capturingHandle().handle);
    for (const options of [{ maxFps: 0 }, { maxLongSide: 720.5 }]) {
      expect(() => stream.frames(options)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('starts the capture on the first read, never for a stream nothing reads', async () => {
    const { handle, state } = capturingHandle();
    const { stream } = await openStream(handle);
    const unread = stream.frames();
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves a stream nobody reads starts no capture
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.starts).toBe(0);

    const reader = stream.frames().getReader();
    const read = reader.read();
    (await running(state))(frame(1));
    expect((await read).value).toMatchObject({ timestamp: 1, scale: 1, redaction: 'incomplete' } satisfies Partial<ScreenFrame>);
    expect(state.starts).toBe(1);
    await unread.cancel();
  });

  it('gives a slow reader the newest frame, never a stale backlog', async () => {
    const { handle, state } = capturingHandle();
    const { stream } = await openStream(handle);
    const reader = stream.frames().getReader();
    const first = reader.read();
    const push = await running(state);
    push(frame(1));
    expect((await first).value?.timestamp).toBe(1);

    for (const n of [2, 3, 4, 5]) push(frame(n));
    expect((await reader.read()).value?.timestamp).toBe(5);
    const next = reader.read();
    push(frame(6));
    expect((await next).value?.timestamp).toBe(6);
  });

  it('paces a reader to its maxFps, keeping only the newest frame of the wait', async () => {
    vi.useFakeTimers();
    try {
      const { handle, state } = capturingHandle();
      const { stream } = await openStream(handle);
      const reader = stream.frames({ maxFps: 10 }).getReader();
      const first = reader.read();
      const push = await running(state);
      push(frame(1));
      expect((await first).value?.timestamp).toBe(1);

      let resolved = false;
      const next = reader.read().then((result) => {
        resolved = true;
        return result;
      });
      push(frame(2));
      push(frame(3));
      await vi.advanceTimersByTimeAsync(99);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await next).value?.timestamp).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one capture among readers and stops it once the last one leaves', async () => {
    const { handle, state } = capturingHandle();
    const { stream } = await openStream(handle);
    const one = stream.frames().getReader();
    const two = stream.frames().getReader();
    const reads = [one.read(), two.read()];
    const push = await running(state);
    push(frame(1));
    const [first, second] = await Promise.all(reads);
    first?.value?.data.fill(0);
    expect(second?.value?.data).toEqual(new Uint8Array([1]));

    await one.cancel();
    const read = two.read();
    push(frame(2));
    expect((await read).value?.timestamp).toBe(2);
    expect(state.stops).toBe(0);

    await two.cancel();
    await vi.waitFor(() => expect(state.stops).toBe(1));
    expect(state.starts).toBe(1);
  });

  it('leaves a for await loop at once on break while the stop is slow, and disposes only once it stopped', async () => {
    let release: () => void = () => undefined;
    const { handle, events, state } = capturingHandle(() => new Promise<void>((resolve) => (release = resolve)));
    const { session, stream } = await openStream(handle);
    void running(state).then((push) => push(frame(1)));
    for await (const each of stream.frames()) {
      expect(each.timestamp).toBe(1);
      break;
    }
    await vi.waitFor(() => expect(events).toEqual(['start', 'stop']));

    const closing = session.close(CLOSE);
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves dispose waits for the slow stop
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['start', 'stop']);
    release();
    await closing;
    expect(events).toEqual(['start', 'stop', 'stopped', 'dispose']);
  });

  it('starts a reader that attaches during a slow stop only once that stop finished', async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const { handle, events, state } = capturingHandle(() => slow);
    const { stream } = await openStream(handle);
    const one = stream.frames().getReader();
    void one.read();
    await running(state);
    await one.cancel();
    await vi.waitFor(() => expect(events).toEqual(['start', 'stop']));

    const read = stream.frames().getReader().read();
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves the new reader does not start during the slow stop
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['start', 'stop']);
    release();
    await vi.waitFor(() => expect(state.starts).toBe(2));
    expect(events).toEqual(['start', 'stop', 'stopped', 'start']);
    state.push?.(frame(2));
    expect((await read).value?.timestamp).toBe(2);
  });

  it('widens the capture for a joining reader, never narrows it for a leaving one, and clears cached frames on close', async () => {
    const { handle, state } = capturingHandle();
    const { session, stream } = await openStream({ ...handle, closeApp: async () => undefined });
    const small = stream.frames({ maxFps: 5, maxLongSide: 320 }).getReader();
    const first = small.read();
    (await running(state))(frame(1));
    expect((await first).value?.timestamp).toBe(1);

    const large = stream.frames({ maxFps: 15, maxLongSide: 1920 }).getReader();
    expect((await large.read()).value?.timestamp).toBe(1);
    await vi.waitFor(() => expect(state.starts).toBe(2));
    expect(state.bounds).toEqual([{ maxFps: 5, maxLongSide: 320 }, { maxFps: 15, maxLongSide: 1920 }]);

    // An unbounded reader joining an explicit 1920px capture lifts every bound, so the surface keeps its own size.
    const unscaled = stream.frames().getReader();
    void unscaled.read();
    await vi.waitFor(() => expect(state.starts).toBe(3));
    expect(state.bounds[2]).toEqual({ maxFps: undefined, maxLongSide: undefined });

    await unscaled.cancel();
    await large.cancel();
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves readers leaving never restart the capture narrower
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.starts).toBe(3);

    // Closing the app clears the cached frame so a newly joining reader waits for a fresh one.
    state.push?.(frame(2));
    expect((await small.read()).value?.timestamp).toBe(2);
    await session.app.close(CLOSE);
    const afterClose = stream.frames({ maxFps: 5, maxLongSide: 320 }).getReader();
    let settled = false;
    const waiting = afterClose.read().then((result) => {
      settled = true;
      return result;
    });
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves a reader after app.close() does not replay the closed screen's frame
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    state.push?.(frame(3));
    expect((await waiting).value?.timestamp).toBe(3);
    await small.cancel();
    await afterClose.cancel();
  });

  it('drops the cached frame of a source the engine cleared, and ends readers with a failure the engine reports', async () => {
    const { handle, state } = capturingHandle();
    const { stream } = await openStream(handle);
    const first = stream.frames().getReader();
    const read = first.read();
    (await running(state))(frame(1));
    expect((await read).value?.timestamp).toBe(1);

    state.clear?.();
    const joining = stream.frames().getReader();
    let settled = false;
    const waiting = joining.read().then((result) => {
      settled = true;
      return result;
    });
    // oxlint-disable-next-line e2e/no-test-sleep -- negative wait: proves a reader after onClear does not replay the cleared source's frame
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    state.push?.(frame(2));
    expect((await waiting).value?.timestamp).toBe(2);

    state.fail?.(new Error('device went away'));
    await expect(joining.read()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('device went away') });
    await expect(first.read()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await vi.waitFor(() => expect(state.stops).toBe(1));
  });

  it('errors a stream with its signal\'s reason or the failed start, and stops a capture its signal left', async () => {
    const { handle, state } = capturingHandle();
    const { stream } = await openStream(handle);
    const signal = new AbortController();
    const reader = stream.frames({ signal: signal.signal }).getReader();
    const read = reader.read();
    await running(state);
    const reason = new Error('viewer left');
    signal.abort(reason);
    await expect(read).rejects.toBe(reason);
    await vi.waitFor(() => expect(state.stops).toBe(1));
    await expect(stream.frames({ signal: AbortSignal.abort(reason) }).getReader().read()).rejects.toBe(reason);
    expect(state.starts).toBe(1);

    const failing = capturingHandle(async () => undefined, async () => Promise.reject(new Error('no screencast')));
    const failed = await openStream(failing.handle);
    await expect(failed.stream.frames().getReader().read()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await vi.waitFor(() => expect(failing.events).toEqual(['start', 'stop', 'stopped']));
  });

  it('stops a start the close abandoned before dispose, so a capture that started late never outlives the handle', async () => {
    const { handle, events } = capturingHandle(async () => undefined, () => new Promise<void>(() => undefined));
    const { session, stream } = await openStream(handle);
    const read = stream.frames().getReader().read();
    await vi.waitFor(() => expect(events).toEqual(['start']));
    await session.close(CLOSE);
    expect(await read).toEqual({ done: true, value: undefined });
    expect(events).toEqual(['start', 'stop', 'stopped', 'dispose']);
  });

  it('closes every stream when the attempt ends or the session closes, stopping the capture before dispose', async () => {
    const { handle, state } = capturingHandle();
    const { stream, endAttempt } = await openStream(handle);
    const ended = stream.frames().getReader();
    const read = ended.read();
    await running(state);
    endAttempt();
    expect(await read).toEqual({ done: true, value: undefined });
    await vi.waitFor(() => expect(state.stops).toBe(1));
    expect(await stream.frames().getReader().read()).toEqual({ done: true, value: undefined });

    const other = capturingHandle();
    const { session, stream: open } = await openStream(other.handle);
    const waiting = open.frames().getReader().read();
    await running(other.state);
    // An odd budget halves to a fraction of a millisecond, which a timer must never be given.
    await session.close({ ...CLOSE, timeoutMs: 2_001 });
    expect(await waiting).toEqual({ done: true, value: undefined });
    expect(other.events).toEqual(['start', 'stop', 'stopped', 'dispose']);

    const idle = capturingHandle();
    const { session: unread } = await openStream(idle.handle);
    await unread.close({ ...CLOSE, timeoutMs: 2_001 });
    expect(idle.events).toEqual(['dispose']);
  });
});
