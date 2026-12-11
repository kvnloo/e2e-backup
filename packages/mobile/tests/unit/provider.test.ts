/**
 * The device provider seam through the engine contract, with a scripted
 * provider and client: leases per slot, the worker data each worker starts
 * with, the daemon each worker drives, the install skip, and release on
 * every path.
 */

import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import { ConfigurationError, type EngineCall, type EnginePrepareResult } from '@e2e-dev/core/engine';
import type { MobileWorkerData } from '../../src/bindings.ts';
import type { DeviceLease, DeviceProvider, DeviceReleaseContext, DeviceRequest } from '../../src/provider.ts';
import { installedPackage } from '../../src/lease/package.ts';
import { cleanup, harness, PROJECT_ROOT, type Harness, type HarnessOptions, IOS_TARGET, OWNER } from '../helpers/harness.ts';
import { deferred } from '../helpers/engine.ts';

/** A scripted provider: leases `lease-n` against `https://n.example`, remembering every call. */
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
        daemon: { baseUrl: `https://${request.slot}.example`, authToken: `token-${request.slot}` },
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

/** What a provider package with its own copy of `@e2e-dev/core` throws: marked as an e2e error, but failing `instanceof`. */
const foreignError = (category: string, code: string, text: string) =>
  Object.assign(new Error(text), { [Symbol.for('e2e.error.v1')]: true, category, code, retryable: false });

/** Runs `prepare` for `slots` workers, its notices into `log`. */
function prepare(h: Harness, slots: number, log: (line: string) => void = () => undefined): Promise<EnginePrepareResult<MobileWorkerData>> {
  return h.prepare({ maxWorkers: slots, onEvent: (event) => log(event.message) });
}

/** Disposes what `prepare` provisioned: closes the sessions it warmed and releases its leases. */
function release(prepared: EnginePrepareResult<MobileWorkerData>): Promise<void> {
  return prepared.dispose!({ signal: new AbortController().signal, timeoutMs: 5_000 });
}

/** The worker data `prepare` handed slot `slot`. */
function workerData(prepared: EnginePrepareResult<MobileWorkerData>, slot: number): MobileWorkerData {
  const data = prepared.workers?.[slot];
  if (data === undefined) throw new Error(`prepare handed no worker for slot ${slot}`);
  return data;
}

/** A worker in a harness of its own, as a worker process starts it from the data `prepare` handed it. */
async function startedWorker(options: HarnessOptions, prepared: EnginePrepareResult<MobileWorkerData>, slot = 0): Promise<Harness> {
  const worker = harness(options);
  await worker.start({ worker: workerData(prepared, slot) });
  return worker;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('device provider', () => {
  it('rejects a provider without a name or the two methods', () => {
    expect(() => harness({ device: { name: '' } as unknown as DeviceProvider })).toThrow(/non-empty `name`/);
    expect(() => harness({ device: null as unknown as DeviceProvider })).toThrow(/non-empty `name`/);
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
    expect(workerData(prepared, 0).binding.leaseId).toBe('lease-0');
  });

  it('leases one device per slot at prepare, warms each through its own daemon, and hands each worker its lease', async () => {
    vi.stubEnv('DEVICE_SERVICE_TOKEN', 't');
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    const lines: string[] = [];
    const prepared = await prepare(h, 2, (line) => lines.push(line));
    expect(cloud.acquired.map((request) => [request.slot, request.slots, request.platform, request.app, request.appPath])).toEqual([
      [0, 2, 'ios', 'Settings', undefined],
      [1, 2, 'ios', 'Settings', undefined],
    ]);
    expect(cloud.acquired[0]!.env['DEVICE_SERVICE_TOKEN']).toBe('t');
    expect(cloud.acquired[0]!.projectRoot).toBe(PROJECT_ROOT);
    // The provider gets the agent-device version actually resolved for this install.
    expect(cloud.acquired[0]!.agentDeviceVersion).toBe(installedPackage(import.meta.resolve('agent-device')).version);
    expect(lines).toEqual([
      'leasing 2 ios device(s) from toy-cloud',
      'toy-cloud (1 of 2): starting',
      'toy-cloud (2 of 2): starting',
      'toy-cloud: leased lease-0 (sim-0)',
      'toy-cloud: leased lease-1 (sim-1)',
      'booting sim-0 (1 of 2)',
      expect.stringMatching(/^sim-0: boot \d+\.\ds, iOS runner \d+\.\ds$/),
      'booting sim-1 (2 of 2)',
      expect.stringMatching(/^sim-1: boot \d+\.\ds, iOS runner \d+\.\ds$/),
    ]);
    // Warmed like a local device, through the leased daemon: a fresh hosted simulator is the coldest device there is.
    expect(h.connections.map((connection) => connection?.daemon)).toEqual([
      { baseUrl: 'https://0.example', authToken: 'token-0' },
      { baseUrl: 'https://1.example', authToken: 'token-1' },
    ]);
    expect(h.sessions).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-0`, `e2e-${OWNER}-run_1-${IOS_TARGET}-1`]);
    expect(h.fake.methods()).toEqual(['devices.boot', 'command.prepare', 'devices.boot', 'command.prepare']);
    expect(h.fake.calls[1]!.args).toEqual({ action: 'ios-runner', platform: 'ios', device: 'sim-0' });
    // Each worker's data is the lease it rides, under a session named after the lease; it survives a trip to a worker process.
    expect(prepared.workers).toEqual([0, 1].map((slot) => ({
      binding: { leaseId: `lease-${slot}`, device: `sim-${slot}`, daemon: { baseUrl: `https://${slot}.example`, authToken: `token-${slot}` }, session: `e2e-${OWNER}-run_1-${IOS_TARGET}-${slot}` },
      session: `e2e-${OWNER}-run_1-${IOS_TARGET}-${slot}`,
      runId: 'run-1',
      targetName: 'ios',
      reservedDevices: ['sim-0', 'sim-1'],
    })));
    expect(JSON.parse(JSON.stringify(prepared.workers))).toEqual(prepared.workers);

    // A worker in another process drives the daemon and device of the lease it was handed, resuming the warmed session.
    const worker = await startedWorker({ device: cloud.impl }, prepared, 1);
    expect(worker.connections.map((connection) => connection?.daemon)).toEqual([{ baseUrl: 'https://1.example', authToken: 'token-1' }]);
    expect(worker.sessions).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-1`]);
    expect(worker.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', device: 'sim-1' });

    // A worker in this process does the same, and the prepared run releases the leases when disposed.
    await h.start({ worker: workerData(prepared, 0) });
    expect(h.connections.at(-1)?.daemon).toEqual({ baseUrl: 'https://0.example', authToken: 'token-0' });
    await release(prepared);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
    expect(lines.at(-1)).toBe('toy-cloud: released 2 device(s)');
    // Nothing left: a second dispose releases nothing.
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
        return { id, daemon: { baseUrl: `https://${id}.example` }, device: id };
      },
      async release(lease) {
        released.push(lease.id);
      },
    };
    const h = harness({ device: impl });
    const first = await prepare(h, 1);
    const second = await prepare(h, 1);
    expect([workerData(first, 0).binding.leaseId, workerData(second, 0).binding.leaseId]).toEqual(['lease-0', 'lease-1']);
    await release(first);
    expect(released).toEqual(['lease-0']);
    await release(second);
    expect(released).toEqual(['lease-0', 'lease-1']);
  });

  it('releases the provider lease while a retained session close is pending', async () => {
    const cloud = provider();
    const runner = harness({ device: cloud.impl });
    const prepared = await prepare(runner, 1);
    const closing = deferred<void>();
    const closed = deferred<object>();
    runner.fake.respond('sessions.close', () => { closing.resolve(); return closed.promise; });
    const releasing = release(prepared);
    await closing.promise;
    try {
      expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
    } finally {
      closed.resolve({});
      await releasing;
    }
    expect(runner.fake.calls.at(-1)).toEqual({ method: 'sessions.close', args: undefined });
  });

  it('asks the provider for the resolved build and leaves the install to the suite when the lease did not', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl, appPath: 'build/App.app' });
    const prepared = await prepare(h, 1);
    expect(cloud.acquired[0]!.appPath).toBe(path.join(PROJECT_ROOT, 'build/App.app'));
    // The lease installed nothing: the build is not on the device, so warm-up boots and starts the runner only, and the worker installs nothing.
    expect(h.fake.methods()).toEqual(['devices.boot', 'command.prepare']);
    const worker = await startedWorker({ device: cloud.impl, appPath: 'build/App.app' }, prepared);
    expect(worker.fake.methods()).toEqual(['devices.boot']);
    await worker.surface.installApp(undefined, {}, new AbortController().signal);
    expect(worker.fake.lastArgs('apps.install')).toMatchObject({ device: 'sim-0', app: 'Settings', appPath: path.join(PROJECT_ROOT, 'build/App.app') });
  });

  it('keeps a leased session for a replacement worker until the prepared run is disposed', async () => {
    const cloud = provider();
    const runner = harness({ device: cloud.impl });
    const prepared = await prepare(runner, 1);
    const retired = await startedWorker({ device: cloud.impl }, prepared);
    await retired.worker.dispose(cleanup(true));
    expect(retired.fake.calls).toEqual([{ method: 'devices.boot', args: { platform: 'ios', device: 'sim-0' } }]);

    const replacement = await startedWorker({ device: cloud.impl }, prepared);
    expect(retired.sessions).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-0`]);
    expect(replacement.sessions).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-0`]);
    expect(replacement.connections).toEqual([
      { leaseId: 'lease-0', device: 'sim-0', daemon: { baseUrl: 'https://0.example', authToken: 'token-0' }, session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0` },
    ]);
    expect(replacement.fake.calls).toEqual([{ method: 'devices.boot', args: { platform: 'ios', device: 'sim-0' } }]);
    await replacement.worker.dispose(cleanup(true));
    expect(replacement.fake.calls).toEqual([{ method: 'devices.boot', args: { platform: 'ios', device: 'sim-0' } }]);

    await release(prepared);
    expect(runner.fake.calls).toEqual([
      { method: 'devices.boot', args: { platform: 'ios', device: 'sim-0' } },
      { method: 'command.prepare', args: { action: 'ios-runner', platform: 'ios', device: 'sim-0' } },
      { method: 'sessions.close', args: undefined },
    ]);
    expect(cloud.acquired.map((request) => request.slot)).toEqual([0]);
    expect(cloud.released).toEqual([
      { id: 'lease-0', device: 'sim-0', daemon: { baseUrl: 'https://0.example', authToken: 'token-0' } },
    ]);
    // The budget the dispose was given reaches the provider, so a lease-ending call knows how long it may take.
    expect(cloud.releaseContexts.map(({ runId, targetName, signal, timeoutMs }) => [runId, targetName, signal instanceof AbortSignal, timeoutMs])).toEqual([['run-1', 'ios', true, 5_000]]);
  });

  it('closes a leased session it was allowed to keep, and fails the dispose, when a device locale cannot be put back', async () => {
    const cloud = provider();
    const runner = harness({ device: cloud.impl });
    const prepared = await prepare(runner, 1);
    const worker = harness({ device: cloud.impl });
    worker.fake.respond('settings.update', (args) => {
      const { state } = args as { state: string };
      if (state === 'en-GB') throw new AppError('COMMAND_FAILED', 'simctl spawn failed');
      return { locale: state, previousLocale: 'en-GB' };
    });
    await worker.start({ worker: workerData(prepared, 0) });
    await worker.open();
    await worker.surface.setLocale('fr-FR', new AbortController().signal);
    await expect(worker.handle.dispose(cleanup())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(worker.worker.dispose({ ...cleanup(true), timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    // The replacement cannot take the restore over, so it gets no session that looks clean.
    expect(worker.fake.calls.map((call) => [call.method, (call.args as { state?: string } | undefined)?.state])).toEqual([
      ['devices.boot', undefined],
      ['settings.update', 'fr-FR'],
      ['settings.update', 'en-GB'],
      ['settings.update', 'en-GB'],
      ['sessions.close', undefined],
    ]);
    await release(prepared);
  });

  it.each([undefined, false])('closes a leased session when the worker is disposed with reuseSignal %j', async (reuseSignal) => {
    const cloud = provider();
    const runner = harness({ device: cloud.impl });
    const prepared = await prepare(runner, 1);
    const worker = await startedWorker({ device: cloud.impl }, prepared);
    await worker.worker.dispose(cleanup(reuseSignal));
    expect(worker.fake.calls).toEqual([
      { method: 'devices.boot', args: { platform: 'ios', device: 'sim-0' } },
      { method: 'sessions.close', args: undefined },
    ]);
    expect(cloud.released).toEqual([]);
    await release(prepared);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('skips the build install when the lease says the provider installed it, and opens that app', async () => {
    const cloud = provider({ installedApp: 'com.example.app' });
    const h = harness({ device: cloud.impl, appPath: 'build/App.app' }, false);
    const prepared = await prepare(h, 1);
    expect(h.fake.methods()).toEqual(['devices.boot', 'command.prepare']);
    await h.start({ worker: workerData(prepared, 0) });
    expect(h.fake.methods().filter((method) => method === 'apps.install')).toEqual([]);
    await h.open();
    await h.handle.restart!({ signal: new AbortController().signal, timeoutMs: 30_000, origin: 'test' });
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ app: 'com.example.app', device: 'sim-0', relaunch: true });
  });

  it('rejects a lease that reports an installed app for a request without appPath, and releases it', async () => {
    const cloud = provider({ installedApp: 'com.example.app' });
    const h = harness({ device: cloud.impl });
    await expect(prepare(h, 1)).rejects.toMatchObject({
      message: expect.stringContaining('reported an installed app for a request without `appPath`'),
    });
    // The lease was granted, so the failed prepare still released it.
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('rejects a lease whose installed app is a link, before the pool opens it on the device', async () => {
    const cloud = provider({ installedApp: 'file:///etc/passwd' });
    const h = harness({ device: cloud.impl, appPath: 'build/App.app' }, false);
    await expect(prepare(h, 1)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('reported an installed app that is a link'),
    });
    expect(h.fake.methods()).toEqual([]);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('leases nothing for a target with no slots', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    expect(await prepare(h, 0)).toEqual({});
    expect(cloud.acquired).toEqual([]);
    expect(cloud.released).toEqual([]);
  });

  it('hands the workers only the declared lease fields and gives release the provider\'s own object back', async () => {
    const acquiredLeases: DeviceLease[] = [];
    const releasedLeases: DeviceLease[] = [];
    const bookkeeping: DeviceProvider = {
      name: 'notes',
      async acquire(request) {
        // A provider may keep a `leaseId` of its own on the lease; the worker's comes from `id`.
        const lease = { id: `l-${request.slot}`, leaseId: 42, daemon: { baseUrl: 'https://d.example' }, session: { secret: 'x'.repeat(100) } };
        acquiredLeases.push(lease);
        return lease;
      },
      async release(lease) {
        releasedLeases.push(lease);
      },
    };
    const h = harness({ device: bookkeeping });
    const prepared = await prepare(h, 1);
    expect(workerData(prepared, 0).binding).toEqual({ leaseId: 'l-0', daemon: { baseUrl: 'https://d.example' }, session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0` });
    await release(prepared);
    expect(releasedLeases).toEqual(acquiredLeases);
  });

  it('carries client configuration to the worker next to the daemon, and accepts a lease with only that', async () => {
    const scope = { stateDir: '/tmp/devices', tenant: 'cloud', runId: 'run-1', leaseId: 'lease-0', leaseBackend: 'ios-instance', leaseProvider: 'cloud' } as const;
    const scoped: DeviceProvider = {
      name: 'scoped',
      async acquire(request) {
        return request.slot === 0
          ? { id: 'l-0', client: scope }
          : { id: 'l-1', daemon: { baseUrl: 'https://1.example' }, client: { providerOsVersion: '18.0' } };
      },
      async release() {},
    };
    const h = harness({ device: scoped });
    const prepared = await prepare(h, 2);
    // Warm-up already drives each device with its lease's configuration.
    expect(h.connections).toEqual([
      { leaseId: 'l-0', client: scope },
      { leaseId: 'l-1', daemon: { baseUrl: 'https://1.example' }, client: { providerOsVersion: '18.0' } },
    ]);
    expect(prepared.workers?.map((data) => data.binding)).toEqual([
      { leaseId: 'l-0', client: scope, session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0` },
      { leaseId: 'l-1', daemon: { baseUrl: 'https://1.example' }, client: { providerOsVersion: '18.0' }, session: `e2e-${OWNER}-run_1-${IOS_TARGET}-1` },
    ]);
    const worker = await startedWorker({ device: scoped }, prepared);
    expect(worker.connections.map((connection) => connection?.client)).toEqual([scope]);
  });

  it.each([
    ['android', 'browserstack', [] as unknown[][]],
    ['android', 'testmu', [] as unknown[][]],
    ['android', 'revyl', [] as unknown[][]],
    ['ios', 'browserstack', [['interactions.type', { text: '\b' }]]],
    ['android', 'limrun', [['interactions.type', { text: '\b' }]]],
  ] as const)('on %s, Backspace on a device %s leases through agent-device sends %j', async (platform, leaseProvider, sent) => {
    const cloud: DeviceProvider = {
      name: 'cloud',
      async acquire() {
        return { id: 'l-0', client: { leaseProvider, leaseBackend: platform === 'ios' ? 'ios-instance' : 'android-instance' } };
      },
      async release() {},
    };
    const h = harness({ platform, device: cloud });
    const prepared = await h.prepare({ targetName: platform });
    await h.start({ worker: workerData(prepared, 0) });
    await h.open();
    const operation: EngineCall = { signal: new AbortController().signal, timeoutMs: 30_000, origin: 'test' };
    const before = h.fake.calls.length;
    const pressed = h.handle.keyboard!.press({ key: 'Backspace' }, operation);
    // A WebDriver session types the \b as text, so Android refuses it there;
    // Limrun reaches its Android instances over adb, where \b deletes.
    if (sent.length === 0) {
      await expect(pressed).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining(`leased from ${leaseProvider}`) });
    } else {
      await pressed;
    }
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual(sent);
  });

  it('refuses a lease that names neither a daemon nor client configuration, or a client with reserved keys, and still releases it', async () => {
    for (const lease of [
      { id: 'bare' },
      { id: 'session', client: { session: 'mine', leaseId: 'x' } },
      { id: 'daemon-keys', client: { daemonBaseUrl: 'https://d.example' } },
      { id: 'transport', client: { leaseId: 'x', daemonTransport: 'http' } },
      { id: 'not-json', client: { leaseId: 'x', onReady: () => undefined } },
      { id: 'nan', client: { leaseId: 'x', leaseTtlMs: Number.NaN } },
      { id: 'infinity', client: { leaseId: 'x', leaseTtlMs: Number.POSITIVE_INFINITY } },
      { id: 'negative-infinity', client: { leaseId: 'x', leaseTtlMs: Number.NEGATIVE_INFINITY } },
    ]) {
      const released: DeviceLease[] = [];
      const odd: DeviceProvider = {
        name: 'odd',
        acquire: async () => lease as unknown as DeviceLease,
        release: async (granted) => {
          released.push(granted);
        },
      };
      const h = harness({ device: odd });
      await expect(prepare(h, 1)).rejects.toMatchObject({
        message: expect.stringContaining('returned a lease without an id and a daemon baseUrl or JSON client configuration'),
      });
      // The provider allocated a device for it, so it is billed until released: the failed prepare hands back the very object.
      expect(released).toHaveLength(1);
      expect(released[0]).toBe(lease);
    }
  });

  it('has nothing to release for a lease without an id', async () => {
    const released: DeviceLease[] = [];
    const nameless: DeviceProvider = {
      name: 'nameless',
      acquire: async () => ({ daemon: { baseUrl: 'https://d.example' } }) as unknown as DeviceLease,
      release: async (granted) => {
        released.push(granted);
      },
    };
    const h = harness({ device: nameless });
    await expect(prepare(h, 1)).rejects.toMatchObject({
      message: expect.stringContaining('returned a lease without an id and a daemon baseUrl or JSON client configuration'),
    });
    expect(released).toEqual([]);
  });

  it('releases a good lease and a rejected one from the same prepare, and warms neither', async () => {
    const bad = { id: 'bad' };
    const released: DeviceLease[] = [];
    const mixed: DeviceProvider = {
      name: 'mixed',
      acquire: async (request) =>
        request.slot === 0 ? { id: 'lease-0', daemon: { baseUrl: 'https://0.example' }, device: 'sim-0' } : (bad as DeviceLease),
      release: async (granted) => {
        released.push(granted);
      },
    };
    const h = harness({ device: mixed });
    await expect(prepare(h, 2)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('returned a lease without an id and a daemon baseUrl or JSON client configuration'),
    });
    // The bind failed before the warm-up, so no device was booted or opened, and nothing is left to close.
    expect(h.fake.methods()).toEqual([]);
    expect(released.map((lease) => lease.id)).toEqual(['lease-0', 'bad']);
    expect(released[1]).toBe(bad);
  });

  it('releases the slots that leased when another fails, and fails the run before any test', async () => {
    const cloud = provider({ failSlot: 1 });
    const h = harness({ device: cloud.impl });
    await expect(prepare(h, 2)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('device provider "toy-cloud" could not lease a device: no capacity for slot 1'),
    });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('reports a release failure alongside the acquisition failure during rollback', async () => {
    const cloud = provider({ failRelease: true });
    const missing = new ConfigurationError('INVALID_CONFIG', 'token missing');
    const device: DeviceProvider = {
      ...cloud.impl,
      acquire: (request) => request.slot === 1 ? Promise.reject(missing) : cloud.impl.acquire(request),
    };
    const log = vi.fn();
    await expect(prepare(harness({ device }), 2, log)).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      cause: missing,
      message: expect.stringMatching(/token missing[\s\S]*stop failed/),
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('stop failed'));
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('keeps the session close error and both lease ids and errors when two releases reject during rollback', async () => {
    const releaseLease = vi.fn<DeviceProvider['release']>()
      .mockRejectedValueOnce(new Error('access denied'))
      .mockRejectedValueOnce(new Error('service unavailable'));
    const h = harness({ device: { ...provider().impl, release: releaseLease } });
    h.fake.respond('devices.boot', () => { throw new Error('boot refused'); });
    h.fake.respond('sessions.close', () => { throw new Error('close refused'); });
    const notice = vi.fn();
    const detail = [
      'lease cleanup failed',
      'could not release device lease-0: access denied',
      'could not release device lease-1: service unavailable',
    ].join('\n');
    await expect(prepare(h, 2, notice)).rejects.toThrow(`boot refused\na warmed session did not close: close refused\n${detail}`);
    expect(notice).toHaveBeenCalledWith(detail);
  });

  it('reports the rollback timeout when a release ignores its signal', async () => {
    const cloud = provider({ failSlot: 1 });
    const releaseLease = vi.fn<DeviceProvider['release']>(() => new Promise(() => undefined));
    const log = vi.fn();
    const h = harness({ device: { ...cloud.impl, release: releaseLease } });
    vi.useFakeTimers();
    try {
      const failure = expect(prepare(h, 2, log)).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        cause: new Error('no capacity for slot 1'),
        message: expect.stringMatching(/no capacity for slot 1[\s\S]*timed out/),
      });
      await vi.advanceTimersByTimeAsync(29_999);
      const [lease, context] = releaseLease.mock.calls[0]!;
      expect(lease.id).toBe('lease-0');
      expect(context.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(context.signal.aborted).toBe(true);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a rejected lease release alongside a sibling release timeout', async () => {
    const cloud = provider({ failSlot: 2, failRelease: true });
    const log = vi.fn();
    const device: DeviceProvider = {
      ...cloud.impl,
      release: (lease, context) => lease.id === 'lease-1' ? new Promise(() => undefined) : cloud.impl.release(lease, context),
    };
    const notice = 'lease cleanup timed out after 30000ms\ncould not release device lease-0: stop failed';
    vi.useFakeTimers();
    try {
      const failure = expect(prepare(harness({ device }), 3, log)).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringContaining(`no capacity for slot 2\n${notice}`),
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await failure;
      expect(log).toHaveBeenCalledWith(notice);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting when a prepared device release outlasts the dispose signal', async () => {
    const cloud = provider();
    const h = harness({ device: { ...cloud.impl, release: () => new Promise(() => undefined) } });
    const prepared = await prepare(h, 1);
    const abort = new AbortController();
    const disposing = prepared.dispose!({ signal: abort.signal });
    abort.abort();
    await expect(disposing).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('releases every lease when a warm-up fails after leasing', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    h.fake.respond('devices.boot', (args) => {
      if ((args as { device?: string }).device === 'sim-1') throw new Error('boot refused');
      return {};
    });
    await expect(prepare(h, 2)).rejects.toMatchObject({ message: expect.stringContaining('boot refused') });
    expect(h.fake.methods().filter((method) => method === 'sessions.close')).toHaveLength(2);
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
  });

  it('releases the lease when boot fails and bounds the pending session close', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    h.fake.respond('devices.boot', () => { throw new Error('boot refused'); });
    h.fake.respond('sessions.close', () => new Promise(() => undefined));
    const log = vi.fn();
    vi.useFakeTimers();
    try {
      const failure = expect(prepare(h, 1, log)).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringMatching(/boot refused[\s\S]*session close timed out after 30000ms/),
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(h.fake.methods()).toEqual(['devices.boot', 'sessions.close']);
      expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
      expect(cloud.releaseContexts[0]!.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(log).toHaveBeenCalledWith(expect.stringContaining('session close timed out after 30000ms'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a non-Error warm-up failure as the cause when release also fails', async () => {
    const cloud = provider({ failRelease: true });
    const h = harness({ device: cloud.impl });
    h.fake.respond('sessions.close', () => { throw new Error('close refused'); });
    const preparing = prepare(h, 1, (line) => {
      if (line.startsWith('booting ')) throw 'warm-up interrupted';
    });
    await expect(preparing).rejects.toMatchObject({
      cause: 'warm-up interrupted',
      message: expect.stringMatching(/warm-up interrupted[\s\S]*close refused[\s\S]*stop failed/),
    });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0']);
  });

  it('treats an acquire that throws before its first await like any other failed slot', async () => {
    const sync: DeviceProvider = {
      name: 'sync',
      acquire(request) {
        if (request.slot === 1) throw new Error('token missing');
        return Promise.resolve({ id: `l-${request.slot}`, daemon: { baseUrl: 'https://d.example' } });
      },
      async release() {},
    };
    const h = harness({ device: sync });
    await expect(prepare(h, 2)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('could not lease a device: token missing'),
    });
  });

  it('keeps a provider\'s configuration error as one, so the run exits INVALID_CONFIG instead of ENGINE_FAILURE', async () => {
    const unconfigured: DeviceProvider = {
      name: 'unconfigured',
      async acquire() {
        throw new ConfigurationError('INVALID_CONFIG', 'TOY_API_KEY is not set');
      },
      async release() {},
    };
    const h = harness({ device: unconfigured });
    const rejection = prepare(h, 1);
    await expect(rejection).rejects.toBeInstanceOf(ConfigurationError);
    await expect(rejection).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'device provider "unconfigured" could not lease a device: TOY_API_KEY is not set',
    });
  });

  it('keeps a configuration error from another copy of @e2e-dev/core, with its own code', async () => {
    const foreign = foreignError('configuration', 'MISSING_KEY', 'LIMRUN_API_KEY is not set');
    const unconfigured: DeviceProvider = {
      name: 'unconfigured',
      async acquire() {
        throw foreign;
      },
      async release() {},
    };
    const h = harness({ device: unconfigured });
    const rejection = prepare(h, 1);
    await expect(rejection).rejects.toBeInstanceOf(ConfigurationError);
    await expect(rejection).rejects.toMatchObject({
      code: 'MISSING_KEY',
      message: 'device provider "unconfigured" could not lease a device: LIMRUN_API_KEY is not set',
      cause: foreign,
    });
  });

  it('keeps only a marked configuration error: another category, or an unmarked look-alike, is ENGINE_FAILURE', async () => {
    const lookAlike = Object.assign(new Error('not from e2e'), { category: 'configuration', code: 'INVALID_CONFIG' });
    for (const thrown of [foreignError('infrastructure', 'QUOTA_EXCEEDED', 'no devices left'), lookAlike]) {
      const failing: DeviceProvider = {
        name: 'failing',
        async acquire() {
          throw thrown;
        },
        async release() {},
      };
      const rejection = prepare(harness({ device: failing }), 1);
      await expect(rejection).rejects.not.toBeInstanceOf(ConfigurationError);
      await expect(rejection).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: `device provider "failing" could not lease a device: ${thrown.message}`,
      });
    }
  });

  it('keeps a configuration error from release as one, once every lease was tried', async () => {
    const cloud = provider();
    const releaseLease = cloud.impl.release;
    cloud.impl.release = async (lease, context) => {
      await releaseLease(lease, context);
      throw new ConfigurationError('INVALID_CONFIG', 'TOY_API_KEY was revoked');
    };
    const h = harness({ device: cloud.impl });
    const prepared = await prepare(h, 2);
    const rejection = release(prepared);
    await expect(rejection).rejects.toBeInstanceOf(ConfigurationError);
    await expect(rejection).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'device provider "toy-cloud" could not release a device: TOY_API_KEY was revoked',
    });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
  });

  it('reports a release failure once every lease was tried', async () => {
    const cloud = provider({ failRelease: true });
    const h = harness({ device: cloud.impl });
    const prepared = await prepare(h, 2);
    await expect(release(prepared)).rejects.toMatchObject({
      message: expect.stringContaining('could not release a device: stop failed'),
    });
    expect(cloud.released.map((lease) => lease.id)).toEqual(['lease-0', 'lease-1']);
  });

  it('refuses to start a worker without the lease prepare hands it, since a provider leases only there', async () => {
    const cloud = provider();
    const h = harness({ device: cloud.impl });
    await expect(h.start({ worker: null })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('a device provider leases only when the run prepares the target'),
    });
    expect(h.fake.calls).toEqual([]);
    expect(cloud.acquired).toEqual([]);
    expect(cloud.released).toEqual([]);
  });
});
