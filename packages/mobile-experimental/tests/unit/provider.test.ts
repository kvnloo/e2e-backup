import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { held, Refusal } from '../helpers/fake-driver.ts';
import { ConfigurationError, type EngineProvisionResult } from '@e2e-dev/core/engine';
import type { DeviceTransport, MobileResource } from '../../src/bindings.ts';
import type { DeviceLease, DeviceProvider, DeviceReleaseContext, DeviceRequest } from '../../src/provider.ts';
import { cleanup, harness, operation, PROJECT_ROOT, testCall, type Harness, type HarnessOptions, IOS_TARGET } from '../helpers/harness.ts';
import { SETTINGS_ID } from '../helpers/screens.ts';
import { deferred } from '../helpers/engine.ts';

const runnerOn = (slot: number): DeviceTransport => ({ kind: 'ios-xctest', host: '127.0.0.1', port: 8100 + slot, token: `token-${slot}`, udid: `UDID-${slot}` });
const opensRunner = (slot: number) => ({ platform: 'ios', backend: 'ios-xctest', deviceId: `UDID-${slot}`, runner: { host: '127.0.0.1', port: 8100 + slot, token: `token-${slot}` } });
const sessionOf = (slot: number) => `e2e-run_1-${IOS_TARGET}-${slot}`;

function provider(options: { failSlot?: number; installedApp?: string; failRelease?: boolean } = {}) {
  const acquired: DeviceRequest[] = [];
  const released: DeviceLease[] = [];
  const releaseContexts: DeviceReleaseContext[] = [];
  const impl: DeviceProvider = {
    name: 'toy-cloud',
    async acquire(request) {
      acquired.push(request);
      if (request.slot === options.failSlot) throw new Error(`no capacity for slot ${request.slot}`);
      request.log('starting');
      return {
        id: `lease-${request.slot}`,
        transport: runnerOn(request.slot),
        device: `sim-${request.slot}`,
        ...(options.installedApp === undefined ? {} : { installedApp: options.installedApp }),
      };
    },
    async release(lease, context) {
      released.push(lease);
      releaseContexts.push(context);
      if (options.failRelease === true) throw new Error('stop failed');
    },
  };
  return { impl, acquired, released, releaseContexts };
}

const foreignError = (category: string, code: string, text: string) =>
  Object.assign(new Error(text), { [Symbol.for('e2e.error.v1')]: true, category, code, retryable: false });

function prepare(h: Harness, slots: number, log: (line: string) => void = () => undefined): Promise<EngineProvisionResult<MobileResource>> {
  return h.prepare({ demand: slots, onEvent: (event) => log(event.message) });
}

function release(prepared: EngineProvisionResult<MobileResource>): Promise<void> {
  return prepared.dispose!({ signal: new AbortController().signal, timeoutMs: 5_000 });
}

function resourceAt(prepared: EngineProvisionResult<MobileResource>, slot: number): MobileResource {
  const data = prepared.resources?.[slot];
  if (data === undefined) throw new Error(`no prepared resource for slot ${slot}`);
  return data;
}

async function startedWorker(options: HarnessOptions, prepared: EngineProvisionResult<MobileResource>, slot = 0): Promise<Harness> {
  const worker = harness(options);
  await worker.start({ resource: resourceAt(prepared, slot) });
  return worker;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('device provider', () => {
  it('rejects a provider without a name or the two methods', () => {
    expect(() => harness({ device: { name: '' } as unknown as DeviceProvider })).toThrow(/non-empty `name`/);
    expect(() => harness({ device: { name: 'x', acquire: async () => ({}) } as unknown as DeviceProvider })).toThrow(
      /provider "x" must implement release\(\)/,
    );
  });

  it('leases as usual when E2E_DEVICE names a device, since a lease has no local device to name', async () => {
    vi.stubEnv('E2E_DEVICE', 'iPhone 17');
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    const prepared = await prepare(h, 1);
    expect(cloud.acquired.map((request) => request.slot)).toEqual([0]);
    expect(resourceAt(prepared, 0).binding.leaseId).toBe('lease-0');
  });

  it('leases one device per slot at prepare, checks each by opening a driver on it, and hands each worker its lease', async () => {
    vi.stubEnv('DEVICE_SERVICE_TOKEN', 't');
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    const lines: string[] = [];
    const prepared = await prepare(h, 2, (line) => lines.push(line));
    expect(cloud.acquired.map((request) => [request.slot, request.slots, request.platform, request.app, request.appPath])).toEqual([
      [0, 2, 'ios', SETTINGS_ID, undefined],
      [1, 2, 'ios', SETTINGS_ID, undefined],
    ]);
    expect(cloud.acquired[0]!.env['DEVICE_SERVICE_TOKEN']).toBe('t');
    expect(cloud.acquired[0]!.projectRoot).toBe(PROJECT_ROOT);
    expect(lines).toEqual([
      'leasing 2 ios device(s) from toy-cloud',
      'toy-cloud (1 of 2): starting',
      'toy-cloud (2 of 2): starting',
      'toy-cloud: leased lease-0 (sim-0)',
      'toy-cloud: leased lease-1 (sim-1)',
      'preparing sim-0 (1 of 2)',
      'preparing sim-1 (2 of 2)',
    ]);
    expect(h.fake.of('openSession')).toEqual([opensRunner(0), opensRunner(1)]);
    expect(h.fake.methods().toSorted()).toEqual(['close', 'close', 'openSession', 'openSession']);
    expect(prepared.resources).toEqual([0, 1].map((slot) => ({
      binding: { leaseId: `lease-${slot}`, device: `sim-${slot}`, transport: runnerOn(slot) },
      session: sessionOf(slot),
      runId: 'run-1',
      targetName: 'ios',
      receiptDir: expect.any(String),
    })));
    expect(JSON.parse(JSON.stringify(prepared.resources))).toEqual(prepared.resources);

    const worker = await startedWorker({ device: cloud.impl }, prepared, 1);
    expect(worker.fake.of('openSession')).toEqual([opensRunner(1)]);
    expect(worker.surface.boundDevice).toEqual({ session: sessionOf(1), deviceId: 'UDID-1', deviceName: 'sim-1' });

    await release(prepared);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
    expect(cloud.releaseContexts.map(({ runId, targetName, signal, timeoutMs }) => [runId, targetName, signal instanceof AbortSignal, timeoutMs])).toEqual([['run-1', 'ios', true, 5_000], ['run-1', 'ios', true, 5_000]]);
    expect(lines.at(-1)).toBe('toy-cloud: released 2 device(s)');
    await release(prepared);
    expect(cloud.released).toHaveLength(2);
  });

  it('releases each prepared run\'s own leases when two hosts share one engine and target name', async () => {
    let next = 0;
    const released: string[] = [];
    const impl: DeviceProvider = {
      name: 'toy-cloud',
      async acquire() {
        const id = `lease-${next++}`;
        return { id, transport: runnerOn(0), device: id };
      },
      async release(lease) {
        released.push(lease.id);
      },
    };
    const h = harness({ device: impl });
    const first = await prepare(h, 1);
    const second = await prepare(h, 1);
    expect([resourceAt(first, 0).binding.leaseId, resourceAt(second, 0).binding.leaseId]).toEqual(['lease-0', 'lease-1']);
    await release(first);
    expect(released).toEqual(['lease-0']);
    await release(second);
    expect(released).toEqual(['lease-0', 'lease-1']);
  });

  it('asks the provider for the resolved build, and installs it once in prepare when the lease did not', async () => {
    const cloud = provider();
    const appPath = path.join(PROJECT_ROOT, 'build/App.app');
    const h = harness({ device: cloud.impl, appPath: 'build/App.app' }, false);
    const prepared = await prepare(h, 1);
    expect(cloud.acquired[0]!.appPath).toBe(appPath);
    expect(h.fake.methods()).toEqual(['openSession', 'installApp', 'close']);
    expect(h.fake.lastArgs('installApp')).toEqual({ path: appPath, reinstall: false });
    const worker = harness({ device: cloud.impl, appPath: 'build/App.app' }, false);
    await worker.start({ resource: resourceAt(prepared, 0) });
    await worker.open();
    await worker.handle.openApp!(undefined, testCall());
    expect(worker.fake.methods()).not.toContain('installApp');
    expect(worker.fake.lastArgs('openApp')).toMatchObject({ bundleId: 'com.example.app', relaunch: true });
  });

  it('refuses a build that installs another app than the one the config names, and releases the lease', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl, bundleId: 'com.example.shop', appPath: '/build/App.app' });
    h.fake.respond('installApp', () => ({ bundleId: 'com.example.shop.debug', system: false }));
    await expect(prepare(h, 1)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: 'app.appPath /build/App.app installed com.example.shop.debug, but app.bundleId is com.example.shop' });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('lets a replacement worker drive the lease until the prepared run is disposed', async () => {
    const cloud = provider();
    const prepared = await prepare(harness({ device: cloud.impl }), 1);
    for (const reuse of [true, undefined]) {
      const worker = await startedWorker({ device: cloud.impl }, prepared);
      expect(worker.surface.boundDevice.session).toBe(sessionOf(0));
      await worker.worker.dispose(cleanup(reuse));
      expect(worker.fake.methods()).toEqual(['openSession', 'close']);
    }
    expect(cloud.released).toEqual([]);
    await release(prepared);
    expect(cloud.acquired).toHaveLength(1);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('skips the build install when the lease says the provider installed it, and opens that app', async () => {
    const cloud = provider({ installedApp: 'com.example.app' });
    const h = harness({ device: cloud.impl, appPath: 'build/App.app' }, false);
    const prepared = await prepare(h, 1);
    await h.start({ resource: resourceAt(prepared, 0) });
    expect(h.fake.of('installApp')).toEqual([]);
    await h.open();
    await h.handle.openApp!(undefined, testCall());
    expect(h.fake.lastArgs('openApp')).toMatchObject({ bundleId: 'com.example.app', relaunch: true });
  });

  it('rejects a lease with an invalid installedApp (without appPath or a link) and releases it without opening it', async () => {
    const withoutPath = provider({ installedApp: 'com.example.app' });
    await expect(prepare(harness({ device: withoutPath.impl }), 1)).rejects.toMatchObject({
      message: expect.stringContaining('reported an installed app for a request without `appPath`'),
    });
    expect(withoutPath.released.map((lease) => lease.id)).toEqual(['lease-0']);

    const withLink = provider({ installedApp: 'file:///etc/passwd' });
    const h = harness({ device: withLink.impl, appPath: 'build/App.app' }, false);
    await expect(prepare(h, 1)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('reported an installed app that is a link'),
    });
    expect(h.fake.methods()).toEqual([]);
    expect(withLink.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('hands the workers only the declared lease fields and gives release the provider\'s own object back', async () => {
    const acquiredLeases: DeviceLease[] = [];
    const releasedLeases: DeviceLease[] = [];
    const bookkeeping: DeviceProvider = {
      name: 'notes',
      async acquire(request) {
        const lease = { id: `l-${request.slot}`, leaseId: 42, transport: runnerOn(0), metadata: { instance: 'i-1' }, session: { secret: 'x'.repeat(100) } };
        acquiredLeases.push(lease);
        return lease;
      },
      async release(lease) {
        releasedLeases.push(lease);
      },
    };
    const h = harness({ device: bookkeeping });
    const prepared = await prepare(h, 1);
    expect(resourceAt(prepared, 0).binding).toEqual({ leaseId: 'l-0', transport: runnerOn(0), metadata: { instance: 'i-1' } });
    await release(prepared);
    expect(releasedLeases[0]).toBe(acquiredLeases[0]);
  });

  it('opens an Android lease on the ADB server it names', async () => {
    const cloud: DeviceProvider = {
      name: 'cloud',
      acquire: async () => ({ id: 'l-0', transport: { kind: 'adb', serial: 'localhost:6520', adbHost: '127.0.0.1', adbPort: 5038 } }),
      release: async () => undefined,
    };
    const h = harness({ platform: 'android', device: cloud, coordinates: 'px' });
    await prepare(h, 1);
    expect(h.fake.of('openSession')).toEqual([{ platform: 'android', deviceId: 'localhost:6520', adbHost: '127.0.0.1', adbPort: 5038, coordinates: 'px' }]);
  });

  const adb = { kind: 'adb', serial: 'emulator-5554' };
  const webdriver = { kind: 'webdriver', url: 'https://hub.example/wd/hub', sessionId: 's-1', platform: 'ios' };
  const nested = (depth: number): object => (depth === 0 ? {} : { next: nested(depth - 1) });
  it.each<[string, 'ios' | 'android', unknown, string]>([
    ['no transport', 'ios', undefined, 'transport is missing'],
    ['a transport of an unknown kind', 'ios', { kind: 'vnc' }, "transport.kind must be 'adb', 'ios-xctest', 'webdriver', or 'custom'"],
    ['a field the kind does not have', 'android', { ...adb, token: 'x' }, 'transport has an unknown field "token"'],
    ['ADB for an iOS target', 'ios', adb, 'transport.kind adb reaches Android devices alone'],
    ['XCTest for an Android target', 'android', runnerOn(0), 'transport.kind ios-xctest reaches iOS devices alone'],
    ['an ADB server off this machine', 'android', { ...adb, adbHost: '10.0.0.4' }, 'transport.adbHost must be on loopback'],
    ['a runner off this machine', 'ios', { ...runnerOn(0), host: 'runner.example' }, 'transport.host must be on loopback'],
    ['a host that only starts like loopback', 'ios', { ...runnerOn(0), host: '127.0.0.1.example' }, 'transport.host must be on loopback'],
    ['a port out of range', 'ios', { ...runnerOn(0), port: 65_536 }, 'transport.port must be a port from 1 to 65535'],
    ['a runner without its token', 'ios', { ...runnerOn(0), token: undefined }, 'transport.token must be a non-empty string'],
    ['an empty runner token', 'ios', { ...runnerOn(0), token: '' }, 'transport.token must be a non-empty string'],
    ['a runner token that no header can carry', 'ios', { ...runnerOn(0), token: 'hunter22 \u00e9' }, 'transport.token must be visible ASCII characters without spaces'],
    ['a serial with a line break', 'android', { ...adb, serial: 'a\nb' }, 'transport.serial has a control character'],
    ['cleartext WebDriver to a remote host', 'ios', { ...webdriver, url: 'http://hub.example' }, 'url must be https:'],
    ['credentials in the URL', 'ios', { ...webdriver, url: 'https://user:hunter22@hub.example' }, 'url must not carry a user name or password'],
    ['a URL fragment', 'ios', { ...webdriver, url: 'https://hub.example/#' }, 'url must not have a fragment'],
    ['another scheme', 'ios', { ...webdriver, url: 'file:///etc/passwd' }, 'url must be https:'],
    ['a header with a line break', 'ios', { ...webdriver, headers: { 'X-Key': 'a\r\nHost: evil' } }, 'the X-Key header has a control character'],
    ['a Host header', 'ios', { ...webdriver, headers: { hOsT: 'evil.example' } }, 'headers must not set hOsT'],
    ['a header name that is no token', 'ios', { ...webdriver, headers: { 'X Key': 'a' } }, 'headers has a name that is not an HTTP token'],
    ['a session id that leaves the session path', 'ios', { ...webdriver, sessionId: '..' }, 'transport.sessionId is not a session id'],
    ['another platform', 'ios', { ...webdriver, platform: 'android' }, "transport.platform must be 'ios'"],
    ['a function', 'ios', { kind: 'custom', platform: 'ios', data: { onReady: () => undefined } }, 'transport.data must be JSON data'],
    ['a number JSON has no form for', 'ios', { kind: 'custom', platform: 'ios', data: { ttl: Number.NaN } }, 'a number that JSON cannot carry'],
    ['data nested too deep', 'ios', { kind: 'custom', platform: 'ios', data: nested(17) }, 'nested deeper than 16 levels'],
    ['data too large', 'ios', { kind: 'custom', platform: 'ios', data: { blob: 'x'.repeat(65_536) } }, 'larger than 65536 bytes'],
    ['custom data without connect()', 'ios', { kind: 'custom', platform: 'ios', data: {} }, 'has no connect() to open it'],
  ])('refuses a lease with %s before opening it, quoting no value of it, and releases it', async (_what, platform, transport, problem) => {
    const lease = { id: 'odd-1', transport } as DeviceLease;
    const released = vi.fn(async () => undefined);
    const h = harness({ platform, device: { name: 'odd', acquire: async () => lease, release: released } });
    const failure = await prepare(h, 1).catch((cause: unknown) => cause as Error);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining(problem) });
    expect(failure).toHaveProperty('message', expect.not.stringMatching(/hunter22|evil/));
    expect(released).toHaveBeenCalledWith(lease, expect.anything());
    expect(h.fake.calls).toEqual([]);
  });

  it('refuses a lease without an id and releases nothing, since nothing names it', async () => {
    const released = vi.fn(async () => undefined);
    const nameless: DeviceProvider = { name: 'nameless', acquire: async () => ({ transport: runnerOn(0) }) as unknown as DeviceLease, release: released };
    await expect(prepare(harness({ device: nameless }), 1)).rejects.toMatchObject({ message: expect.stringContaining('returned a lease without an id') });
    expect(released).not.toHaveBeenCalled();
  });

  it('releases a good lease and a rejected one from the same prepare, and opens neither', async () => {
    const bad = { id: 'bad' };
    const released: DeviceLease[] = [];
    const mixed: DeviceProvider = {
      name: 'mixed',
      acquire: async (request) =>
        request.slot === 0 ? { id: 'lease-0', transport: runnerOn(0) } : (bad as DeviceLease),
      release: async (granted) => {
        released.push(granted);
      },
    };
    const h = harness({ device: mixed });
    await expect(prepare(h, 2)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('returned a lease the engine cannot use: transport is missing'),
    });
    expect(h.fake.methods()).toEqual([]);
    expect(released.map((lease) => lease.id)).toEqual(['lease-0', 'bad']);
    expect(released[1]).toBe(bad);
  });

  it('releases the slots that leased when another fails asynchronously or synchronously, and fails the run before any test', async () => {
    const cloud = provider({ failSlot: 1 });
    await expect(prepare(harness({ device: cloud.impl }), 2)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('device provider "toy-cloud" could not lease a device: no capacity for slot 1'),
    });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);

    const released: DeviceLease[] = [];
    const sync: DeviceProvider = {
      name: 'sync',
      acquire(request) {
        if (request.slot === 1) throw new Error('token missing');
        return Promise.resolve({ id: `l-${request.slot}`, transport: runnerOn(0) });
      },
      async release(lease) {
        released.push(lease);
      },
    };
    await expect(prepare(harness({ device: sync }), 2)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('could not lease a device: token missing'),
    });
    expect(released.map((lease) => lease.id)).toEqual(['l-0']);

    const late: DeviceLease[] = [];
    const queued: DeviceProvider = {
      name: 'queued',
      async acquire(request) {
        if (request.slot === 1) throw new Error('no capacity');
        // oxlint-disable-next-line e2e/no-test-sleep -- a fake provider with a slow acquire that the abort signal ends
        if (request.slot === 3) await delay(5_000, undefined, { signal: request.signal });
        await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
        if (request.slot === 0) throw new Error('could not stop queued session');
        return { id: `q-${request.slot}`, transport: runnerOn(0) };
      },
      async release(lease) {
        late.push(lease);
      },
    };
    const log = vi.fn();
    const preparing = prepare(harness({ device: queued }), 4, log);
    await expect(preparing).rejects.toThrow('could not lease a device: no capacity');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not stop queued session'));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('slot 4'));
    await expect(preparing).rejects.toThrow('could not stop queued session');
    await expect(preparing).rejects.not.toThrow('slot 4');
    expect(late.map((lease) => lease.id)).toEqual(['q-2']);
  });

  it('cancels a pending acquire on run interruption and releases its late lease without opening it', async () => {
    const cloud = provider();
    const queued = deferred();
    const device: DeviceProvider = {
      ...cloud.impl,
      async acquire(request) {
        queued.resolve();
        await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
        return cloud.impl.acquire(request);
      },
    };
    const h = harness({ device });
    const abort = new AbortController();
    const preparing = h.prepare({ demand: 1, signal: abort.signal });
    await queued.promise;
    abort.abort();
    await expect(preparing).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
    expect(h.fake.methods()).toEqual([]);
  });

  it('keeps the first failure while cancelling a stalled sibling, and closes the driver that opens late', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    const opened = deferred();
    h.fake.respond('openSession', async ({ deviceId }) => {
      if (deviceId !== 'UDID-0') throw new Refusal('ENGINE_FAILURE', `${deviceId} refused`);
      await opened.promise;
    });
    await expect(prepare(h, 3)).rejects.toHaveProperty('message', expect.stringMatching(/UDID-1 refused$/));
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1', 'lease-2']);
    expect(h.fake.methods()).not.toContain('close');
    opened.resolve();
    await vi.waitFor(() => expect(h.fake.of('close')).toHaveLength(1));
  });

  it('honors run cancellation before preparing throws and skips unstarted slots', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    const abort = new AbortController();
    const preparing = h.prepare({
      demand: 2,
      signal: abort.signal,
      onEvent: ({ message }) => {
        if (message.startsWith('preparing ')) {
          abort.abort();
          throw new Error('late failure');
        }
      },
    });
    await expect(preparing).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).toEqual([]);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
  });

  it('names a rejected rollback release in the acquisition failure, keeping its class and code', async () => {
    const cloud = provider({ failRelease: true });
    const missing = new ConfigurationError('INVALID_CONFIG', 'token missing');
    const device: DeviceProvider = { ...cloud.impl, acquire: (request) => (request.slot === 1 ? Promise.reject(missing) : cloud.impl.acquire(request)) };
    const log = vi.fn();
    const detail = 'device provider "toy-cloud" could not release device lease-0: stop failed';
    const rejection = prepare(harness({ device }), 2, log);
    await expect(rejection).rejects.toBeInstanceOf(ConfigurationError);
    await expect(rejection).rejects.toMatchObject({ code: 'INVALID_CONFIG', cause: expect.objectContaining({ cause: missing }), message: `device provider "toy-cloud" could not lease a device: token missing\n${detail}` });
    expect(log).toHaveBeenCalledWith(`cleanup after failed prepare: ${detail}`);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('names every rejected release when a device does not open', async () => {
    const releaseLease = vi.fn<DeviceProvider['release']>()
      .mockRejectedValueOnce(new Error('access denied'))
      .mockRejectedValueOnce(new Error('service unavailable'));
    const h = harness({ device: { ...provider().impl, release: releaseLease } });
    h.fake.respond('openSession', () => { throw new Refusal('ENGINE_FAILURE', 'the runner refused'); });
    await expect(prepare(h, 2)).rejects.toThrow('the runner refused\ndevice provider "toy-cloud" could not release device lease-0: access denied; could not release device lease-1: service unavailable');
  });

  it('fails the run when another session drives a leased device, since there is no other one to move to', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    h.fake.respond('openSession', ({ deviceId }) => { throw held(deviceId); });
    await expect(prepare(h, 1)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('another session drives the device UDID-0') });
    expect(h.fake.of('openSession')).toHaveLength(1);
    expect(cloud.released).toHaveLength(1);
  });

  it('stops waiting for a prepared release once the dispose signal aborts', async () => {
    const cloud = provider();
    const h = harness({ device: { ...cloud.impl, release: () => new Promise(() => undefined) } });
    const prepared = await prepare(h, 1);
    const abort = new AbortController();
    const disposing = prepared.dispose!({ signal: abort.signal });
    abort.abort();
    await expect(disposing).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'device provider "toy-cloud" did not release device lease-0 before cleanup was cancelled',
    });
  });

  it('preserves configuration errors from acquire (including cross-realm copies) and wraps other errors as ENGINE_FAILURE', async () => {
    const local = new ConfigurationError('INVALID_CONFIG', 'TOY_API_KEY is not set');
    const foreign = foreignError('configuration', 'MISSING_KEY', 'LIMRUN_API_KEY is not set');
    for (const [thrown, code] of [[local, 'INVALID_CONFIG'], [foreign, 'MISSING_KEY']] as const) {
      const unconfigured: DeviceProvider = { name: 'unconfigured', acquire: async () => { throw thrown; }, release: async () => undefined };
      const rejection = prepare(harness({ device: unconfigured }), 1);
      await expect(rejection).rejects.toBeInstanceOf(ConfigurationError);
      await expect(rejection).rejects.toMatchObject({
        code,
        message: `device provider "unconfigured" could not lease a device: ${thrown.message}`,
        cause: thrown,
      });
    }

    const lookAlike = Object.assign(new Error('not from e2e'), { category: 'configuration', code: 'INVALID_CONFIG' });
    for (const thrown of [foreignError('infrastructure', 'QUOTA_EXCEEDED', 'no devices left'), lookAlike]) {
      const failing: DeviceProvider = { name: 'failing', acquire: async () => { throw thrown; }, release: async () => undefined };
      const rejection = prepare(harness({ device: failing }), 1);
      await expect(rejection).rejects.not.toBeInstanceOf(ConfigurationError);
      await expect(rejection).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: `device provider "failing" could not lease a device: ${thrown.message}`,
      });
    }
  });

  it('tries every lease on release failure, keeping ConfigurationError only when every failure is one', async () => {
    const allConfig = provider();
    const releaseAllConfig = allConfig.impl.release;
    allConfig.impl.release = async (lease, context) => {
      await releaseAllConfig(lease, context);
      throw new ConfigurationError('INVALID_CONFIG', 'TOY_API_KEY was revoked');
    };
    const preparedConfig = await prepare(harness({ device: allConfig.impl }), 2);
    const configRejection = release(preparedConfig);
    await expect(configRejection).rejects.toBeInstanceOf(ConfigurationError);
    await expect(configRejection).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'device provider "toy-cloud" could not release device lease-0: TOY_API_KEY was revoked; could not release device lease-1: TOY_API_KEY was revoked',
    });
    expect(allConfig.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);

    const mixed = provider();
    const releaseMixed = mixed.impl.release;
    mixed.impl.release = async (lease, context) => {
      await releaseMixed(lease, context);
      if (lease.id === 'lease-0') throw new ConfigurationError('INVALID_CONFIG', 'TOY_API_KEY was revoked');
      // oxlint-disable-next-line e2e/no-test-sleep -- a fake provider whose second release fails later than the first
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error('stop failed');
    };
    const preparedMixed = await prepare(harness({ device: mixed.impl }), 2);
    const mixedRejection = release(preparedMixed);
    await expect(mixedRejection).rejects.not.toBeInstanceOf(ConfigurationError);
    await expect(mixedRejection).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'device provider "toy-cloud" could not release device lease-0: TOY_API_KEY was revoked; could not release device lease-1: stop failed',
    });
    expect(mixed.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
  });

  it('keeps the transport\'s secrets out of a failed release and of a failed connect', async () => {
    const transport: DeviceTransport = { kind: 'webdriver', url: 'https://hub.example/wd/hub?key=query-secret', sessionId: 'session-secret', headers: { Authorization: 'Basic header-secret' }, platform: 'ios' };
    const leaky = new Error('GET https://hub.example/wd/hub?key=query-secret/session/session-secret with Basic header-secret: 401');
    const connect = vi.fn(async () => { throw leaky; });
    const h = harness({ device: { name: 'leaky', acquire: async () => ({ id: 'l-0', transport }), release: async () => { throw leaky; }, connect } });
    const failure = await prepare(h, 1).catch((cause: unknown) => cause as Error);
    const chain = [failure, (failure as Error).cause, ((failure as Error).cause as Error | undefined)?.cause].map((cause) => String((cause as Error | undefined)?.message)).join('\n');
    expect(chain).toContain('could not connect');
    expect(chain).toContain('could not release device l-0');
    expect(chain).not.toMatch(/query-secret|session-secret|header-secret/);
  });

  it('refuses to start a worker without the lease prepare hands it, since a provider leases only there', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    await expect(h.start({ resource: null })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('a device provider leases only when the run prepares the target'),
    });
    expect(h.fake.calls).toEqual([]);
    expect(cloud.acquired).toEqual([]);
    expect(cloud.released).toEqual([]);
  });
});

describe('a provider that connects its own driver', () => {
  const data = { instance: 'i-1', secret: 'custom-secret' };

  it('drives the lease through the adapter connect() returns, and closes it with the worker', async () => {
    const other = harness({ platform: 'android' });
    const connect = vi.fn(async () => other.fake.adapter({ id: 'cloud-1', name: 'Cloud Pixel' }));
    const device: DeviceProvider = { name: 'own', acquire: async () => ({ id: 'l-0', transport: { kind: 'custom', platform: 'android', data }, metadata: { region: 'eu' } }), release: async () => undefined, connect };
    const h = harness({ platform: 'android', device, coordinates: 'px' });
    const prepared = await prepare(h, 1);
    await h.start({ resource: resourceAt(prepared, 0) });
    expect(connect).toHaveBeenLastCalledWith(
      { id: 'l-0', transport: { kind: 'custom', platform: 'android', data }, metadata: { region: 'eu' } },
      { platform: 'android', coordinates: 'px', env: process.env, signal: expect.any(AbortSignal) },
    );
    await h.open();
    await h.handle.openApp!(undefined, operation());
    await h.worker.dispose(cleanup());
    expect(h.fake.calls).toEqual([]);
    expect(other.fake.methods()).toEqual(['close', 'openApp', 'snapshot', 'close']);
  });

  it('refuses what its adapter leaves out, and a connect() that returns no driver', async () => {
    const { session, snapshot, close } = harness().fake.adapter();
    let connected: unknown = { session, snapshot, close };
    const device: DeviceProvider = { name: 'own', acquire: async () => ({ id: 'l-0', transport: { kind: 'custom', platform: 'ios', data } }), release: async () => undefined, connect: async () => connected as never };
    const h = harness({ device });
    const prepared = await prepare(h, 1);
    await h.start({ resource: resourceAt(prepared, 0) });
    await h.open();
    await expect(h.handle.openApp!(undefined, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('this device does not support openApp') });
    connected = { snapshot };
    await expect(prepare(h, 1)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'device provider "own" returned a driver without a session, snapshot(), and close() for lease l-0' });
  });
});
