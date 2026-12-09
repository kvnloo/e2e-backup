/** The agent-device engine's worker and handle lifecycle over a scripted client: start, open, dispose, options, and builds. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { cleanup, deviceOn, harness, openHandle, operation, testCall } from '../helpers/harness.ts';
import { deviceOwner } from '../../src/session-lock.ts';
import { observed, screenRootOf } from '../helpers/engine.ts';

// The harness's project root, `/project`, is not on disk: a build under it
// counts as present, so `installApp` reaches the fake client.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, existsSync: (file: import('node:fs').PathLike) => String(file).startsWith('/project/') || fs.existsSync(file) };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('lifecycle', () => {
  it('boots once per worker under the session it was handed, launches the app only when asked, and closes on dispose', async () => {
    const h = harness();
    await openHandle(h);
    expect(h.sessions).toEqual(['e2e-device']);
    expect(h.fake.methods()).toEqual(['devices.boot', 'apps.open']);
    expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', pick: 'newest' });
    expect(h.fake.lastArgs('apps.open')).toEqual({ app: 'Settings', platform: 'ios', relaunch: true });

    await h.handle.dispose(cleanup());
    await h.handle.dispose(cleanup());
    // A handle launches nothing on its own: the app is where the last test left it.
    await h.open();
    expect(h.fake.methods().filter((m) => m === 'apps.open')).toHaveLength(1);

    await h.worker.dispose(cleanup());
    expect(h.fake.methods().at(-1)).toBe('sessions.close');
    await h.worker.dispose(cleanup());
    expect(h.fake.methods().filter((m) => m === 'sessions.close')).toHaveLength(1);

    // Another worker of the same engine boots again: the config-held engine outlives a worker.
    await h.start({ worker: { binding: {}, session: 'e2e-second', runId: 'run-1', targetName: 'second' } });
    expect(h.sessions).toEqual(['e2e-device', 'e2e-second']);
  });

  it('never lets a stale handle disposed again close the handle that replaced it on the worker\'s device', async () => {
    const h = harness();
    const first = await openHandle(h);
    await first.dispose(cleanup());
    const second = await h.open();
    const primary = second.surface;
    await first.dispose(cleanup());
    // The replacement still holds the worker's device, and the stale handle reaches it no more.
    expect(h.runtime.open.has(primary)).toBe(true);
    expect(() => first.surface).toThrow('this mobile handle was disposed');
    await expect(h.engine.observe!(first, {}, testCall())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await second.dispose(cleanup());
    expect(h.runtime.open.has(primary)).toBe(false);
  });

  it('honours an explicit session and device, and does not open anything without a pinned app', async () => {
    const h = harness({ session: 'qa-run', device: 'iPhone 16e' }, false);
    await openHandle(h);
    expect(h.sessions).toEqual(['qa-run']);
    expect(h.fake.methods()).toEqual(['devices.boot']);
    expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', device: 'iPhone 16e' });
  });

  it('starts each worker on the device prepare bound it, in this process or another, under that device\'s session', async () => {
    const pool = ['iPhone 17', 'iPhone 17 Pro'] as const;
    const h = harness({ device: pool, session: 'qa' });
    const { workers } = await h.prepare({ maxWorkers: 2 });
    expect(workers?.map((worker) => worker.session)).toEqual(['qa', 'qa-1']);

    // A worker process has its own engine; the claim prepare took travels in the worker data.
    const second = harness({ device: pool, session: 'qa' });
    await second.start({ worker: workers![1]! });
    expect(second.sessions).toEqual(['qa-1']);
    expect(second.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', device: 'iPhone 17 Pro' });
    await second.open();
    await second.engine.restart!(second.handle, operation());
    expect(second.fake.lastArgs('apps.open')).toEqual({ app: 'Settings', platform: 'ios', device: 'iPhone 17 Pro', relaunch: true });
  });

  it('opens a second handle on another free device of the pool, and refuses one when none is free', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    await openHandle(h);
    const first = h.handle;
    const second = await h.worker.open({ signal: new AbortController().signal });
    expect(second.surface).not.toBe(first.surface);
    expect(h.sessions).toContain('e2e-iPhone_17_Pro');
    expect(h.fake.calls.filter((call) => call.method === 'devices.boot').map((call) => call.args)).toContainEqual({ platform: 'ios', device: 'iPhone 17 Pro' });
    const closes = h.fake.methods().filter((m) => m === 'sessions.close').length;
    // Closing it ends its session and gives the device back; the first handle stays open.
    await second.dispose(cleanup());
    expect(h.fake.methods().filter((m) => m === 'sessions.close').length).toBe(closes + 1);
    const again = await h.worker.open({ signal: new AbortController().signal });
    await again.dispose(cleanup());

    // One device, already driven: another context has nowhere to run.
    const single = harness({ device: 'iPhone 17' });
    await openHandle(single);
    await expect(single.worker.open({ signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('another context needs another ios device'),
    });

    // A provider's lease is the only device a worker may drive.
    const lease = { leaseId: 'lease-0', daemon: { baseUrl: 'https://0.example' }, device: 'sim-0' };
    const leased = harness({ device: { name: 'toy-cloud', acquire: async () => ({ id: 'lease-0' }), release: async () => undefined } });
    await leased.start({ worker: { binding: { ...lease, session: 'e2e-lease-lease-0' }, session: 'e2e-lease-lease-0', runId: 'run-1', targetName: 'ios' } });
    await leased.open();
    await expect(leased.worker.open({ signal: new AbortController().signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('gives back the device a second context was opening when the worker is disposed meanwhile', async () => {
    // The first boot of iPhone 17 Pro learns its id inside the pool's acquire; the second is the new surface's start.
    for (const hung of [1, 2]) {
      const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
      await openHandle(h);
      let boots = 0;
      let finish: (() => void) | undefined;
      h.fake.respond('devices.boot', (args) => {
        if ((args as { device?: string }).device !== 'iPhone 17 Pro' || ++boots !== hung) return {};
        return new Promise((resolve) => (finish = () => resolve({})));
      });
      const opening = h.worker.open({ signal: new AbortController().signal });
      await vi.waitFor(() => expect(finish).toBeDefined());
      await h.worker.dispose(cleanup());
      finish!();
      await expect(opening, `boot ${hung}`).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'this mobile worker was disposed while a context opened on it' });
      expect(deviceOwner('iPhone 17 Pro'), `boot ${hung}`).toBeUndefined();
      expect(h.runtime.open.size, `boot ${hung}`).toBe(0);
      await expect(h.worker.open({ signal: new AbortController().signal })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    }
  });

  it('fails a context.device kept past its handle with INVALID_STATE instead of driving the next handle', async () => {
    const h = harness();
    await openHandle(h);
    const device = deviceOn(h.engine, h.handle);
    await device.home();
    await h.handle.dispose(cleanup());
    await h.open();
    const homes = h.fake.methods().filter((method) => method === 'command.home').length;
    await expect(device.home()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(() => device.unstable_raw).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(h.fake.methods().filter((method) => method === 'command.home')).toHaveLength(homes);
    // The live handle's own device still drives it.
    await deviceOn(h.engine, h.handle).home();
    expect(h.fake.methods().filter((method) => method === 'command.home')).toHaveLength(homes + 1);
  });

  it('never hands a second context the device the first one drives under the `session` option', async () => {
    const booted = (id: string) => ({ platform: 'ios', id, name: id, booted: true });
    const h = harness({ device: undefined, session: 'qa' });
    h.fake.respond('devices.list', () => [booted('A')]);
    h.fake.respond('devices.boot', (args) => ({ id: (args as { udid?: string }).udid ?? 'A', device: 'A' }));
    await openHandle(h, { worker: null });
    expect(h.surface.boundDevice).toMatchObject({ session: 'qa', deviceId: 'A' });
    // A is still the device under `qa`: no second context on it, under any session name.
    await expect(h.worker.open({ signal: new AbortController().signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    h.fake.respond('devices.list', () => [booted('A'), booted('B')]);
    const second = await h.worker.open({ signal: new AbortController().signal });
    // Named from the claim, never `qa-<n>`: those name the run's worker slots, which another worker's daemon session may be.
    expect(second.surface.boundDevice).toMatchObject({ session: expect.stringMatching(/^qa-[0-9a-f]{12}$/), deviceId: 'B' });
    expect(second.surface.boundDevice?.session).not.toMatch(/^qa-\d+$/);
    await second.dispose(cleanup());
  });

  it('binds a worker to the device E2E_DEVICE names and a second context to another free one', async () => {
    vi.stubEnv('E2E_DEVICE', 'A');
    const booted = (id: string) => ({ platform: 'ios', id, name: id, booted: true });
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [booted('A'), booted('B')]);
    h.fake.respond('devices.boot', (args) => ({ id: (args as { udid?: string; device?: string }).udid ?? (args as { device?: string }).device ?? 'A' }));
    await openHandle(h, { worker: null });
    expect(h.surface.boundDevice).toMatchObject({ deviceId: 'A' });
    // The variable names the run's device, which the worker holds: a second context takes from the configured pool.
    const second = await h.worker.open({ signal: new AbortController().signal });
    expect(second.surface.boundDevice).toMatchObject({ deviceId: 'B' });
    await second.dispose(cleanup());
  });

  it('claims a free device for a worker started without prepare, leaves one another engine holds, and gives it back on dispose', async () => {
    const pool = ['iPhone 17', 'iPhone 17 Pro'] as const;
    const a = harness({ device: pool });
    await a.start({ worker: null });
    expect(a.sessions.at(-1)).toBe('e2e-iPhone_17');
    // A nested launch() in this process is another engine: the outer worker's claim keeps it off that device.
    const b = harness({ device: pool });
    await b.start({ worker: null });
    expect(b.sessions.at(-1)).toBe('e2e-iPhone_17_Pro');
    const c = harness({ device: pool });
    await expect(c.start({ worker: null })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('no free ios device for this worker'),
    });
    await a.worker.dispose(cleanup());
    await c.start({ worker: null });
    expect(c.sessions.at(-1)).toBe('e2e-iPhone_17');
  });

  it('keeps a leased session open for a replacement worker on reuseSignal, and closes a local one either way', async () => {
    const binding = { leaseId: 'lease-0', daemon: { baseUrl: 'https://0.example' }, device: 'sim-0', session: 'e2e-lease-lease-0' };
    const leased = harness();
    await leased.start({ worker: { binding, session: 'e2e-lease-lease-0', runId: 'run-1', targetName: 'ios' } });
    expect(leased.connections).toEqual([{ ...binding }]);
    await leased.worker.dispose(cleanup(true));
    expect(leased.fake.methods()).not.toContain('sessions.close');

    // A permission revoked while the dispose runs (the parent disconnected) closes the session after all.
    const revoked = harness();
    await revoked.start({ worker: { binding, session: 'e2e-lease-lease-0', runId: 'run-1', targetName: 'ios' } });
    const reuse = new AbortController();
    const disposing = revoked.worker.dispose(cleanup(reuse.signal));
    reuse.abort();
    await disposing;
    expect(revoked.fake.methods()).toContain('sessions.close');

    const replaced = harness();
    await replaced.start({ worker: { binding, session: 'e2e-lease-lease-0', runId: 'run-1', targetName: 'ios' } });
    await replaced.worker.dispose(cleanup());
    expect(replaced.fake.methods()).toContain('sessions.close');

    const local = harness();
    await local.start();
    await local.worker.dispose(cleanup(true));
    expect(local.fake.methods()).toContain('sessions.close');
  });

  it('carries the configured settle window on actions, and none when settle is false; both budgets are non-negative integers', async () => {
    const slow = harness({ settle: 600 });
    await openHandle(slow);
    const node = await observed(slow, 'About');
    await slow.engine.perform!(slow.handle, node.ref, { kind: 'tap' }, operation());
    expect(slow.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4', settle: true, settleQuietMs: 600 });

    const none = harness({ settle: false });
    await openHandle(none);
    const target = await observed(none, 'About');
    await none.engine.perform!(none.handle, target.ref, { kind: 'tap' }, operation());
    expect(none.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
    await none.engine.back!(none.handle, operation());
    expect(none.fake.lastArgs('command.back')).toEqual({});
    const screen = await screenRootOf(none);
    await none.engine.perform!(none.handle, screen.ref, { kind: 'swipe', direction: 'down' }, operation());
    expect(none.fake.lastArgs('interactions.scroll')).toEqual({ direction: 'down' });

    // A test's own step never settles: its `expect` polls for the outcome.
    const step = testCall();
    const slowScreen = await screenRootOf(slow);
    await slow.engine.perform!(slow.handle, slowScreen.ref, { kind: 'swipe', direction: 'up', momentum: 'slow' }, step);
    expect(slow.fake.lastArgs('interactions.scroll')).toEqual({ direction: 'up', postGestureStabilization: false });

    expect(() => harness({ settle: -1 })).toThrow(/non-negative integer/);
    expect(() => harness({ settle: 1.5 })).toThrow(/non-negative integer/);
    expect(() => harness({ transition: -5 })).toThrow(/non-negative integer/);
    expect(() => harness({ transition: 0.5 })).toThrow(/non-negative integer/);
  });

  it('rejects a blank device name at config time', () => {
    expect(() => harness({ device: '' })).toThrow(/must not be blank/);
    expect(() => harness({ device: ['iPhone 17', ' '] })).toThrow(/must not be blank/);
  });

  it('refuses a snapshot or videoTouches value it would read as the default, and keeps the valid ones', () => {
    for (const [snapshot, shown] of [['Interactive', '"Interactive"'], ['interactiv', '"interactiv"'], ['none', '"none"'], [true, 'true']] as const) {
      expect(() => harness({ snapshot } as never)).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: `mobile: \`snapshot\` must be 'full' or 'interactive', got ${shown}` }),
      );
    }
    for (const [videoTouches, shown] of [['false', '"false"'], [0, '0'], [1, '1'], [null, 'null']] as const) {
      expect(() => harness({ videoTouches } as never)).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: `mobile: \`videoTouches\` must be true or false, got ${shown}` }),
      );
    }
    for (const options of [{ snapshot: 'full' }, { snapshot: 'interactive' }, { snapshot: undefined }, { videoTouches: true }, { videoTouches: false }, { videoTouches: undefined }] as const) {
      expect(() => harness(options)).not.toThrow();
    }
    expect(() => harness({ snapshot: 'Full' } as never)).toThrow('got "Full"');
  });

  it('rejects an empty pool at config time', () => {
    expect(() => harness({ device: [] })).toThrow(/empty pool/);
  });

  it('rejects a link as the bundle id at config time, before prepare could open it on a device', () => {
    const { validate } = harness().engine;
    for (const link of ['file:///etc/passwd', 'https://example.com/verify?token=s3cret', 'myapp://orders/42']) {
      expect(() => validate!({ bundleId: link }, {})).toThrowError(
        expect.objectContaining({
          code: 'INVALID_CONFIG',
          message: expect.stringContaining('device.openLink'),
        }),
      );
    }
    expect(() => validate!({ bundleId: 'https://example.com/verify?token=s3cret' }, {})).toThrowError(
      expect.objectContaining({ message: expect.not.stringContaining('s3cret') }),
    );
    expect(validate!({ bundleId: 'Notes: Pro' }, {})).toEqual({ appIdentity: 'Notes: Pro' });
  });

  it('takes undefined for every optional option, so env-driven configs need no conditional spreads', async () => {
    const h = harness(
      { device: undefined, session: undefined, snapshot: undefined, settle: undefined, transition: undefined },
      false,
    );
    await openHandle(h);
    expect(h.sessions).toEqual(['e2e-device']);
    expect(h.fake.methods()).toEqual(['devices.boot']);
    expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', pick: 'newest' });
  });

  it('installs nothing on its own; device.installApp() with no path installs the engine build and pins what it installed', async () => {
    const h = harness({ appPath: './build/App.app' }, false);
    h.fake.respond('apps.install', () => ({
      app: './build/App.app',
      appPath: '/project/build/App.app',
      platform: 'ios',
      bundleId: 'com.example.app',
      identifiers: {},
    }));
    expect([h.engine.restart, h.engine.reset, h.engine.back, h.engine.navigate].every((member) => typeof member === 'function')).toBe(true);
    await h.start();
    await h.open();
    expect(h.fake.methods()).toEqual(['devices.boot']);

    const signal = new AbortController().signal;
    expect(await h.surface.installApp(undefined, {}, signal)).toEqual({ app: 'com.example.app', bundleId: 'com.example.app' });
    expect(h.fake.lastArgs('apps.install')).toEqual({ platform: 'ios', appPath: '/project/build/App.app' });
    // From here on the installed bundle is the pinned app: app.open() launches it, reset clears it.
    await h.engine.restart!(h.handle, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ app: 'com.example.app', platform: 'ios', relaunch: true });
    await h.engine.reset!(h.handle, operation());
    expect(h.fake.lastArgs('settings.update')).toEqual({ platform: 'ios', setting: 'clear-app-state', state: 'clear', app: 'com.example.app' });
    expect(h.fake.methods().filter((m) => m === 'apps.install')).toHaveLength(1);

    // A build named by path that is the engine's own counts the same; another path pins nothing.
    await h.surface.installApp('build/App.app', {}, signal);
    expect(h.fake.lastArgs('apps.install')).toEqual({ platform: 'ios', appPath: '/project/build/App.app' });
    await h.surface.installApp('other/Other.app', {}, signal);
    expect(h.fake.lastArgs('apps.install')).toEqual({ platform: 'ios', appPath: '/project/other/Other.app' });
    expect(h.surface.pinnedApp).toBe('com.example.app');
  });

  it('unpins the build installApp pinned once uninstallApp removes it', async () => {
    const signal = new AbortController().signal;
    const h = harness({ appPath: './build/App.app' }, false);
    h.fake.respond('apps.install', () => ({ app: './build/App.app', appPath: '/project/build/App.app', platform: 'ios', bundleId: 'com.example.app', identifiers: {} }));
    h.fake.respond('apps.uninstall', () => ({ app: 'com.example.app', wasInstalled: true }));
    await h.start();
    await h.open();
    await h.surface.installApp(undefined, {}, signal);
    expect(h.surface.pinnedApp).toBe('com.example.app');
    expect(await h.surface.uninstallApp(undefined, signal)).toBe(true);
    expect(h.fake.lastArgs('apps.uninstall')).toEqual({ platform: 'ios', app: 'com.example.app' });
    expect(h.surface.pinnedApp).toBeUndefined();
    await expect(h.engine.restart!(h.handle, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('device.installApp()'),
    });
    expect(h.fake.methods()).not.toContain('apps.open');
  });

  it('unpins by the id agent-device removed when uninstallApp is given a display name', async () => {
    const signal = new AbortController().signal;
    const h = harness({ appPath: './build/App.app' }, false);
    h.fake.respond('apps.install', () => ({ app: './build/App.app', appPath: '/project/build/App.app', platform: 'ios', bundleId: 'com.example.app', identifiers: {} }));
    h.fake.respond('apps.uninstall', () => ({ app: 'Example', appId: 'com.example.app', wasInstalled: true }));
    await h.start();
    await h.open();
    await h.surface.installApp(undefined, {}, signal);
    expect(await h.surface.uninstallApp('Example', signal)).toBe(true);
    expect(h.surface.pinnedApp).toBeUndefined();
  });

  it('drops a handle located before uninstallApp', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appBundleId: 'com.example.app' }));
    h.fake.respond('apps.uninstall', () => ({ app: 'Example', appId: 'com.example.app', wasInstalled: true }));
    const about = await observed(h, 'About');
    await h.surface.uninstallApp('Example', new AbortController().signal);
    await expect(h.engine.perform!(h.handle, about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('drops a handle when the session knows the app by display name and uninstallApp gets its id', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appBundleId: undefined, appName: 'Example' }));
    h.fake.respond('apps.uninstall', () => ({ app: 'com.example.app', appId: 'com.example.app', wasInstalled: true }));
    const about = await observed(h, 'About');
    await h.surface.uninstallApp('com.example.app', new AbortController().signal);
    await expect(h.engine.perform!(h.handle, about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await h.surface.closeApp(operation().signal);
    expect(h.fake.lastArgs('apps.close')).not.toMatchObject({ app: 'Example' });
  });

  it('pins the package an Android install reports, and refuses the build path as an app id', async () => {
    const signal = new AbortController().signal;
    const h = harness({ appPath: './build/app.apk', platform: 'android' }, false);
    h.fake.respond('apps.install', () => ({
      app: '/project/build/app.apk',
      appPath: '/project/build/app.apk',
      platform: 'android',
      appId: 'dev.example.app',
      package: 'dev.example.app',
      identifiers: {},
    }));
    await h.start();
    await h.open();
    expect(await h.surface.installApp(undefined, {}, signal)).toEqual({ app: 'dev.example.app', bundleId: 'dev.example.app' });
    await h.engine.restart!(h.handle, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ app: 'dev.example.app', platform: 'android', relaunch: true });

    // agent-device 0.21.18 echoes the path as `app` when it cannot read the
    // package; that path is not something `open` can launch.
    const unnamed = harness({ appPath: './build/app.apk', platform: 'android' }, false);
    unnamed.fake.respond('apps.install', () => ({ app: '/project/build/app.apk', appPath: '/project/build/app.apk', platform: 'android', identifiers: {} }));
    await unnamed.start();
    await unnamed.open();
    await expect(unnamed.surface.installApp(undefined, {}, signal)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('reported no bundle id or package'),
    });
    expect(unnamed.surface.pinnedApp).toBeUndefined();
    await expect(unnamed.engine.restart!(unnamed.handle, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('device.installApp()'),
    });
    expect(unnamed.fake.methods()).not.toContain('apps.open');

    // An `app` passed in is what the build opens by, reported or not.
    expect(await unnamed.surface.installApp(undefined, { app: 'dev.example.app' }, signal)).toEqual({ app: 'dev.example.app' });
    expect(unnamed.surface.pinnedApp).toBe('dev.example.app');
  });

  it('installs the engine build under the pinned app and device, and keeps opening the pinned app', async () => {
    const h = harness({ bundleId: 'com.example.app', appPath: '/builds/app.apk', device: 'Pixel 8', platform: 'android' });
    h.fake.respond('apps.install', () => ({ app: 'com.example.app', appPath: '/builds/app.apk', platform: 'android', identifiers: {} }));
    await openHandle(h);
    expect(h.fake.methods()).toEqual(['devices.boot', 'apps.open']);
    await h.surface.installApp(undefined, {}, new AbortController().signal);
    expect(h.fake.lastArgs('apps.install')).toEqual({
      platform: 'android',
      device: 'Pixel 8',
      app: 'com.example.app',
      appPath: '/builds/app.apk',
    });
    expect(h.fake.lastArgs('apps.open')).toEqual({ app: 'com.example.app', platform: 'android', device: 'Pixel 8', relaunch: true });
  });

  it('refuses installApp() without a build, and reports a build that does not install as the install step', async () => {
    const none = harness();
    await openHandle(none);
    await expect(none.surface.installApp(undefined, {}, new AbortController().signal)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const h = harness({ appPath: './missing.app' }, false);
    h.fake.respond('apps.install', () => {
      throw new Error('no such file: missing.app');
    });
    await h.start();
    await expect(h.surface.installApp(undefined, {}, new AbortController().signal)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(h.fake.methods()).toEqual(['devices.boot', 'apps.install']);
  });

  it('refuses a second open on one surface, and treats a cold worker\'s dispose as a no-op', async () => {
    const h = harness();
    await h.start();
    await h.open();
    await expect(h.surface.open({ signal: new AbortController().signal })).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const cold = harness();
    await cold.start();
    await expect(cold.worker.dispose(cleanup())).resolves.toBeUndefined();
    await expect(cold.worker.dispose(cleanup())).resolves.toBeUndefined();
  });

  it('gives up on a session close that outlives the cleanup budget', async () => {
    const h = harness();
    h.fake.respond('sessions.close', () => new Promise(() => undefined));
    await openHandle(h);
    const exhausted = new AbortController();
    exhausted.abort();
    await expect(h.worker.dispose({ signal: exhausted.signal })).resolves.toBeUndefined();
  });

  it('keeps the device a context claimed until a session close past the cleanup budget settles', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    await openHandle(h);
    const second = await h.worker.open({ signal: new AbortController().signal });
    expect(deviceOwner('iPhone 17 Pro')?.pid).toBe(process.pid);
    let finish: (() => void) | undefined;
    h.fake.respond('sessions.close', () => new Promise((resolve) => (finish = () => resolve({}))));
    const exhausted = new AbortController();
    exhausted.abort();
    await second.dispose({ signal: exhausted.signal });
    // The device's session is named after it: another run taking it now could resume the session the late close ends.
    expect(finish).toBeDefined();
    expect(deviceOwner('iPhone 17 Pro')?.pid).toBe(process.pid);
    finish!();
    await vi.waitFor(() => expect(deviceOwner('iPhone 17 Pro')).toBeUndefined());
  });
});
