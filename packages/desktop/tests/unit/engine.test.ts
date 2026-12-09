import { describeEngine, EngineError, type EngineCall, type EngineEvent, type EngineStepFactory, type EngineStepOptions, type EngineWorker, type Screen } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { defineDesktop, desktop, type DesktopHandle } from '../../src/engine.ts';
import type { DesktopContextMembers } from '../../src/fixtures.ts';
import { resolveOptions } from '../../src/options.ts';
import { fakeDriver, killSpawned, snapshotAnswer, type FakeDriver } from '../helpers/fake-driver.ts';

const signal = new AbortController().signal;
const workers: EngineWorker<DesktopHandle>[] = [];

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.dispose({ signal }).catch(() => undefined);
  killSpawned();
});

const call = (extra: Partial<EngineCall> = {}): EngineCall => ({ signal, timeoutMs: 10_000, origin: 'test', ...extra });

/** A step builder that records nothing and runs each call on the test's own budget. */
const steps: EngineStepFactory = <Args extends unknown[], Result>(_options: EngineStepOptions<Args>, run: (step: EngineCall, ...args: Args) => Promise<Result>) =>
  (...args: Args): Promise<Result> => run(call(), ...args);

/** A desktop engine on the scripted driver, its one worker started for the sign-in form. */
async function started(fake: FakeDriver = fakeDriver({ snapshot: [snapshotAnswer('macos/sign-in-form')] }), options: Parameters<typeof resolveOptions>[0] = {}) {
  const engine = defineDesktop(resolveOptions({ settle: false, ...options }), 'macos', () => fake);
  const notices: string[] = [];
  const worker = await engine.start({ app: { declared: { bundleId: 'dev.e2e.spike.form' } }, projectRoot: process.cwd(), headed: false, signal, onNotice: (line) => notices.push(line) });
  workers.push(worker);
  return { engine, worker, fake, notices };
}

describe('desktop()', () => {
  it('offers keys without physicalInput, and the pointer-only actions with physicalInput alone', () => {
    const plain = desktop();
    const physical = desktop({ physicalInput: true });
    expect(plain.spiVersion).toBe(2);
    expect(plain.actions?.kinds).not.toContain('doubleTap');
    expect(plain.actions?.kinds).not.toContain('hover');
    // A key goes into the app's own event queue, which reaches its key window while it stays in the background.
    expect(plain.actions?.kinds).toContain('press');
    expect(plain.keyboard).toBeDefined();
    expect(plain.pointerActions).toBeUndefined();
    expect(plain.performAt).toBeUndefined();
    expect(physical.actions?.kinds).toEqual(expect.arrayContaining(['doubleTap', 'hover', 'press']));
    expect(physical.pointerActions?.kinds).toEqual(expect.arrayContaining(['tap', 'doubleTap', 'secondaryTap', 'hover']));
    expect(physical.keyboard).toBeDefined();
    expect(describeEngine(plain)).not.toHaveProperty('workers');
    expect(describeEngine(plain)).not.toHaveProperty('launchArgumentValues');
  });

  it('refuses options it does not take', () => {
    expect(() => resolveOptions({ settle: 1.5 })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    // The agent-desktop executable is gone: a config that still names one fails to load, rather than run on something else.
    expect(() => resolveOptions({ binary: '/usr/local/bin/agent-desktop' } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions({ snapshot: 'all' as never })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions({ bogus: 1 } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(resolveOptions({ settle: false })).toMatchObject({ settleMs: 0, physicalInput: false, interactiveOnly: false });
    expect(resolveOptions({})).toMatchObject({ maxDepth: 24 });
    expect(resolveOptions({ maxDepth: 50 })).toMatchObject({ maxDepth: 50 });
    for (const maxDepth of [0, 51, 2.5]) expect(() => resolveOptions({ maxDepth })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions(null as unknown as undefined)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('attaches to a running copy only when desktop({ attach }) says so', () => {
    expect(resolveOptions({})).toMatchObject({ attach: false });
    expect(resolveOptions({ attach: true })).toMatchObject({ attach: true });
    expect(() => resolveOptions({ attach: 'yes' as unknown as boolean })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('refuses an app it cannot launch, and names the app it binds saved sessions to', () => {
    const engine = desktop();
    const check = (app: Record<string, unknown>, fileApp = false) => () => engine.validate?.(app, fileApp ? { fileApp } : {});
    expect(check({ url: 'http://localhost:3000' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ url: 'file:///tmp/index.html' }, true)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/names a file/) }));
    expect(check({})).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 42 })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', permissions: { camera: 'grant' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', launchArguments: { '-e2e': true } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', launchArguments: { e2e: true } })()).toEqual({ appIdentity: 'com.example.app' });
    expect(check({ appPath: 'build/App.zip' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ appPath: 'build/App.app' })()).toEqual({ appIdentity: 'build/App.app' });
    // A config loads on any OS, so a Windows build passes here too; start refuses the other OS's.
    expect(check({ appPath: 'build\\App.exe' })).not.toThrow();
    expect(check({ appPath: 'build/APP.EXE' })).not.toThrow();
    expect(check({ appPath: 'build/App.exe.zip' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('labels its platform with the OS the config loads on', async () => {
    await onPlatform('darwin', async () => expect(desktop().platform).toBe('macos'));
    await onPlatform('win32', async () => expect(desktop().platform).toBe('windows'));
  });

  it('prepares one worker, and loads the driver before any starts', async () => {
    let loads = 0;
    const engine = defineDesktop(resolveOptions({}), 'macos', () => {
      loads += 1;
      return fakeDriver();
    });
    await expect(engine.prepare?.({ runId: 'run', targetName: 'mac', app: { declared: { bundleId: 'com.example.app' } }, projectRoot: process.cwd(), headed: false, maxWorkers: 4, signal, onNotice: () => undefined })).resolves.toEqual({ workers: [{}] });
    expect(loads).toBe(1);
  });

  it.each(['linux', 'freebsd'] as const)('loads on %s, and reports a target there as unsupported before it starts', async (platform) => {
    await onPlatform(platform, async () => {
      const engine = desktop();
      const unsupported = { code: 'UNSUPPORTED_CAPABILITY', message: `desktop() is not supported on ${platform}: it drives macOS and Windows apps only` };
      await expect(Promise.resolve().then(() => engine.prepare?.({} as never))).rejects.toMatchObject(unsupported);
      await expect(Promise.resolve().then(() => engine.start({} as never))).rejects.toMatchObject(unsupported);
      await expect(engine.doctor?.({} as never)).resolves.toEqual([{ id: 'platform', status: 'fail', message: unsupported.message }]);
    });
  });
});

describe('desktop(): worker and handles', () => {
  it('starts a worker, says which driver it runs, and opens one handle at a time', async () => {
    const { engine, worker, notices } = await started();
    expect(notices).toEqual(['desktop driver 0.0.0-test on macOS']);
    const first = await worker.open({ signal });
    await expect(engine.info?.(first, call())).resolves.toEqual({ platform: 'macos', 'desktop-driver': '0.0.0-test' });
    await expect(worker.open({ signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/one context at a time/) });
    await first.dispose({ signal });
    // A disposed handle is closed for good, and the worker serves the next one.
    expect(() => first.surface).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    const second = await worker.open({ signal });
    await second.dispose({ signal });
  });

  it('attaches to a running copy on macOS in any session, and refuses attach on Windows', async () => {
    await expect(started(undefined, { attach: true })).resolves.toBeDefined();
    const windows = defineDesktop(resolveOptions({ attach: true }), 'windows', () => fakeDriver());
    await expect(windows.start({ app: { declared: { bundleId: 'notepad' } }, projectRoot: process.cwd(), headed: false, signal, onNotice: () => undefined })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringMatching(/attaches on macOS only/),
    });
  });

  it('emits the screen a locate read as a snapshot event, and only when the handle is traced', async () => {
    const { engine, worker } = await started();
    const events: EngineEvent[] = [];
    const traced = await worker.open({ signal, traced: true, onEvent: (event) => events.push(event) });
    await engine.restart?.(traced, call());
    const button = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } } as const;
    await engine.locate?.(traced, button, call());
    expect(events.map((event) => event.type)).toEqual(['snapshot']);
    await traced.dispose({ signal });
    const quiet = await worker.open({ signal, onEvent: (event) => events.push(event) });
    await engine.restart?.(quiet, call());
    await engine.locate?.(quiet, button, call());
    expect(events).toHaveLength(1);
  });

  it('presses a key with its modifiers held, and refuses a full-page screenshot and observation', async () => {
    const { engine, worker, fake } = await started();
    const handle = await worker.open({ signal });
    await engine.restart?.(handle, call());
    await engine.keyboard?.press(handle, { key: 'a', modifiers: ['ControlOrMeta'] }, call());
    expect(fake.of('press').at(-1)?.args[0]).toMatchObject({ combo: 'cmd+a' });
    await expect(engine.artifacts?.screenshot(handle, { fullPage: true }, call())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    // An observation's pixels too, before anything is read.
    const reads = fake.calls.length;
    await expect(engine.observe!(handle, { pixels: true, fullPage: true }, call())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('full-page screenshot is not supported') });
    expect(fake.calls).toHaveLength(reads);
  });

  it('times out, rather than cancels, an open whose budget ran out', async () => {
    const { engine, worker } = await started();
    const handle = await worker.open({ signal });
    const spent = AbortSignal.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its budget', { retryable: false }));
    await expect(engine.restart?.(handle, call({ signal: spent }))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('adds context.desktop, whose calls run on the open handle', async () => {
    const { engine, worker, fake } = await started();
    const handle = await worker.open({ signal });
    await engine.restart?.(handle, call());
    // The handle's type carries what `extend` adds; the member itself is typed loosely.
    // Desktop builds no locator over the focused screen, so it never reads the one `extend` gets.
    const context = engine.extend?.(handle, steps, {} as Screen).context as DesktopContextMembers | undefined;
    expect(context?.desktop.platform).toBe('macos');
    await context?.desktop.keyboard.press('Enter');
    expect(fake.of('press').at(-1)?.args[0]).toMatchObject({ combo: 'return' });
    await handle.dispose({ signal });
    await expect(context?.desktop.windows()).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});

/** Runs `body` while `process.platform` reads `platform`. */
async function onPlatform(platform: NodeJS.Platform, body: () => Promise<void>): Promise<void> {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    await body();
  } finally {
    if (real !== undefined) Object.defineProperty(process, 'platform', real);
  }
}
