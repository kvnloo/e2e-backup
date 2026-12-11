import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineCall, type EngineSessionHandle, type LocatorExpression } from '@e2e-dev/core/lib/engine/index';
import { createHandleSession } from '@e2e-dev/core/lib/engine/session';

const call = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' } as const;
const expression: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } };

/** A session over a handle whose `autoLaunch` runs `launch`, and a log of what reached the handle. */
async function launching(launch: (launchCall: EngineCall) => Promise<void>, launchTimeoutMs = 30_000) {
  const log: string[] = [];
  const budgets: number[] = [];
  const handle: EngineSessionHandle = {
    observe: async () => ({ root: { ref: { id: 'root', revision: 'r' }, role: 'root', name: '', children: [] }, viewport: { width: 1, height: 1 } }),
    locate: async () => {
      log.push('locate');
      return [];
    },
    restart: async () => void log.push('restart'),
    screens: {
      list: async () => [{ id: 'one', title: '', focused: true, first: true }],
      focus: async () => void log.push('focus'),
      close: async () => undefined,
    },
    artifacts: { screenshot: async () => new Blob([new Uint8Array([1])], { type: 'image/png' }) },
    // Not async: a `launch` that throws before returning a promise throws here, as an engine's synchronous autoLaunch does.
    autoLaunch: (launchCall) => {
      log.push('autoLaunch');
      budgets.push(launchCall.timeoutMs);
      return launch(launchCall);
    },
    dispose: async () => undefined,
  };
  const engine = defineEngine({
    name: 'native',
    version: '1.0.0',
    platform: 'fake',
    async start() {
      return { open: async () => handle, dispose: async () => undefined };
    },
  });
  const worker = await engine.start({ app: { declared: {} }, projectRoot: process.cwd(), headed: false, signal: call.signal, onEvent: () => undefined });
  const { session, open } = createHandleSession({ engine, targetName: 'app', artifactsDir: tmpdir(), launchTimeoutMs });
  await open(worker, { signal: call.signal });
  return { session, log, budgets };
}

describe("a handle's autoLaunch", () => {
  it('runs once, before the first screen operation, on the launch budget', async () => {
    const { session, log, budgets } = await launching(async () => undefined);
    await session.locate(expression, call);
    await session.locate(expression, call);
    expect(log).toEqual(['autoLaunch', 'locate', 'locate']);
    expect(budgets).toEqual([30_000]);
    await session.close(call);
  });

  it('fails at the launch timeout when autoLaunch ignores its signal', async () => {
    const { session } = await launching(() => new Promise<void>(() => undefined), 100);
    const started = Date.now();
    await expect(session.locate(expression, { ...call, timeoutMs: 60_000 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(5_000);
    await session.close(call);
  });

  it('never runs for a runner-owned read: failure evidence and a held step read the screen as it is', async () => {
    const { session, log } = await launching(async () => undefined);
    await session.observe(call, { launch: false });
    await session.artifacts.screenshot?.('failure', call, { launch: false });
    expect(log).toEqual([]);
    await session.observe(call);
    expect(log).toEqual(['autoLaunch']);
    await session.close(call);
  });

  it('runs before focusing a screen, so activating a cold app launches it', async () => {
    const { session, log } = await launching(async () => undefined);
    await session.windows.focus('one', call);
    expect(log).toEqual(['autoLaunch', 'focus']);
    await session.close(call);
  });

  it('never runs for an app lifecycle call, which launches on its own', async () => {
    const { session, log } = await launching(async () => undefined);
    await session.app.restart?.(call);
    expect(log).toEqual(['restart']);
    await session.close(call);
  });

  it('is tried again by the next operation after it failed', async () => {
    let attempts = 0;
    const { session, log } = await launching(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('simulator not ready');
    });
    await expect(session.locate(expression, call)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await session.locate(expression, call);
    expect(log).toEqual(['autoLaunch', 'autoLaunch', 'locate']);
    await session.close(call);
  });

  it('runs once for an engine step that reads the app, shared with the screen operations after it', async () => {
    const { session, log, budgets } = await launching(async () => undefined);
    await Promise.all([session.app.ensureLaunched(call), session.app.ensureLaunched(call)]);
    await session.locate(expression, call);
    expect(log).toEqual(['autoLaunch', 'locate']);
    expect(budgets).toEqual([30_000]);
    await session.close(call);
  });

  it('never runs again for an engine step after a screen operation launched the app', async () => {
    const { session, log } = await launching(async () => undefined);
    await session.locate(expression, call);
    await session.app.ensureLaunched(call);
    expect(log).toEqual(['autoLaunch', 'locate']);
    await session.close(call);
  });

  it('goes on when the operation that started it stops waiting, and the next one waits for the same launch', async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const { session, log } = await launching(() => held);
    const controller = new AbortController();
    const first = session.locate(expression, { ...call, signal: controller.signal });
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    const second = session.locate(expression, call);
    finish();
    await second;
    expect(log).toEqual(['autoLaunch', 'locate']);
    await session.close(call);
  });

  it('is tried again after it threw before returning a promise', async () => {
    let attempts = 0;
    const { session, log } = await launching(() => {
      attempts += 1;
      if (attempts === 1) throw new Error('simulator not booted');
      return Promise.resolve();
    });
    await expect(session.locate(expression, call)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await session.locate(expression, call);
    expect(log).toEqual(['autoLaunch', 'autoLaunch', 'locate']);
    await session.close(call);
  });

  it('spends none of the operation\'s own budget, which starts once the launch ends', async () => {
    const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 200));
    const located = await launching(slow);
    await located.session.locate(expression, { ...call, timeoutMs: 50 });
    expect(located.log).toEqual(['autoLaunch', 'locate']);
    await located.session.close(call);
    // An agent's observation, as the first operation on the screen.
    const observed = await launching(slow);
    await expect(observed.session.observe({ ...call, timeoutMs: 50 })).resolves.toMatchObject({ viewport: { width: 1 } });
    expect(observed.log).toEqual(['autoLaunch']);
    await observed.session.close(call);
  });

  it('never dispatches an operation whose signal aborted during the launch, which goes on for the next', async () => {
    const { session, log } = await launching(() => new Promise((resolve) => setTimeout(resolve, 200)));
    const controller = new AbortController();
    const started = Date.now();
    const first = session.locate(expression, { ...call, timeoutMs: 10, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(Date.now() - started).toBeLessThan(150);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(log).toEqual(['autoLaunch']);
    await session.locate(expression, call);
    expect(log).toEqual(['autoLaunch', 'locate']);
    await session.close(call);
  });

  it('surfaces an INVALID_STATE it threw, as the operation\'s error', async () => {
    const { session, log } = await launching(async () => {
      throw Object.assign(new Error('shutting down'), { code: 'INVALID_STATE' });
    });
    await expect(session.locate(expression, call)).rejects.toThrow(/shutting down/);
    expect(log).toEqual(['autoLaunch']);
    await session.close(call);
  });
});
