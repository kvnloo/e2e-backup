/**
 * `externallyManaged`: the engine attaches to an agent-device session
 * something outside the run opened, over a scripted client. It drives that
 * exact session and the daemon a provider's lease names, never boots the
 * device, starts its runner, or opens the app on its own, and never closes
 * the session or stops a recording it did not start, on the normal path or
 * a failing one; a provider's lease is still released.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { AppError } from 'agent-device';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnginePrepareResult } from '@e2e-dev/core/engine';
import type { MobileWorkerData } from '../../src/bindings.ts';
import { claimAttachment } from '../../src/pool.ts';
import type { DeviceLease, DeviceProvider } from '../../src/provider.ts';
import { deferred } from '../helpers/engine.ts';
import { cleanup, deviceOn, harness, openHandle, operation, type Harness, type HarnessOptions, IOS_TARGET, OWNER } from '../helpers/harness.ts';

beforeEach(() => {
  // A device the shell names (`e2e run --device`) would be checked against every fixture's session.
  vi.stubEnv('E2E_DEVICE', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const SESSION = 'qa-session';
/** What agent-device's session list answers with the attached session open on `U-ATT`, beside another session. */
const LISTED = [
  { name: 'other', device: { platform: 'ios', id: 'U-OTHER', name: 'iPhone Air' } },
  { name: SESSION, device: { platform: 'ios', id: 'U-ATT', name: 'iPhone 17' } },
];

/** A harness attached to `SESSION`, whose daemon lists it open. */
function attached(options: HarnessOptions = {}, listed: unknown = LISTED): Harness {
  const h = harness({ session: SESSION, externallyManaged: true, ...options });
  h.fake.respond('sessions.list', () => listed);
  return h;
}

/** Methods that would boot, prepare, shut down, or close the attached session's device. */
const OWNING = new Set(['devices.boot', 'devices.shutdown', 'command.prepare', 'sessions.close']);
const owning = (h: Harness): string[] => h.fake.methods().filter((method) => OWNING.has(method));

/** The worker data `prepare` hands the attached session's one slot. */
const attachedWorker = (runId = 'run-1', targetName = 'ios'): MobileWorkerData => ({ binding: { deviceId: 'U-ATT', session: SESSION }, session: SESSION, runId, targetName });

/** Disposes what `prepare` took: the sessions it warmed and the leases it holds. */
function release(prepared: EnginePrepareResult<MobileWorkerData>): Promise<void> {
  return prepared.dispose!({ signal: new AbortController().signal, timeoutMs: 5_000 });
}

/** A scripted provider leasing `lease-n` against `https://n.example`, reporting a device id of its own; `releasing` holds each release. */
function provider(releasing?: Promise<void>) {
  const released: DeviceLease[] = [];
  const impl: DeviceProvider = {
    name: 'toy-cloud',
    async acquire(request) {
      return { id: `lease-${request.slot}`, daemon: { baseUrl: `https://${request.slot}.example` }, deviceId: `cloud-device-${request.slot}` };
    },
    async release(lease) {
      await releasing;
      released.push(lease);
    },
  };
  return { impl, released };
}

describe('externallyManaged options', () => {
  it('needs a boolean and an open session named, and drives one device, not a list', () => {
    expect(() => harness({ session: SESSION, externallyManaged: 'yes' as unknown as boolean })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'mobile: `externallyManaged` must be true or false, got "yes"' }),
    );
    for (const session of [undefined, ' ']) {
      expect(() => harness({ session, externallyManaged: true })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/`session` is missing or blank/) }));
    }
    for (const device of [['iPhone 17', 'iPhone Air'], []]) {
      expect(() => harness({ session: SESSION, externallyManaged: true, device })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/drives one device/) }));
    }
    expect(() => harness({ session: SESSION, externallyManaged: true, device: ' ' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    // Off, or left out, the `session` option is a prefix as before.
    expect(harness({ session: 'qa', externallyManaged: false }).runtime.pool.sessionFor('run-1', 0, 'ios')).toBe(`qa-${OWNER}-run_1-${IOS_TARGET}-0`);
    const { pool } = attached().runtime;
    expect(pool.sessionFor('run-1', 0, 'ios')).toBe(SESSION);
    expect(() => pool.sessionFor('run-1', 1, 'ios')).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
  });
});

describe('prepare on an attached session', () => {
  it('binds the device the session lists under that exact session, runs one worker, and neither warms nor closes it', async () => {
    const h = attached();
    const lines: string[] = [];
    const prepared = await h.prepare({ maxWorkers: 3, onEvent: (event) => lines.push(event.message) });
    expect(prepared.workers).toEqual([attachedWorker()]);
    expect(h.sessions).toEqual([SESSION]);
    expect(h.fake.methods()).toEqual(['sessions.list']);
    expect(lines).toEqual([`session ${SESSION} is externally managed, so the target runs 1 worker of 3`, `attached to session ${SESSION} on U-ATT`]);
    await release(prepared);
    expect(owning(h)).toEqual([]);
  });

  it('fails cleanly, touching nothing, when the session is not open, is on another platform, or drives another device than configured', async () => {
    const missing = attached({}, [LISTED[0]]);
    await expect(missing.prepare()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/no agent-device session "qa-session" is open to attach to \(open: "other"\)/) });
    const android = attached({}, [{ name: SESSION, device: { platform: 'android', id: 'emulator-5554', name: 'Pixel 9' } }]);
    await expect(android.prepare()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'agent-device session "qa-session" is on android, not ios' });
    const other = attached({ device: 'iPhone Air' });
    await expect(other.prepare()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/drives iPhone 17 \(U-ATT\), not the configured device iPhone Air/) });
    for (const h of [missing, android, other]) expect(h.fake.methods()).toEqual(['sessions.list']);
    // A configured name or id the session's device answers to binds it, spelled as agent-device would match it.
    for (const device of ['iphone 17', 'iPhone_17', 'iPhone  17', 'U-ATT']) {
      const named = attached({ device });
      expect((await named.prepare()).workers?.[0]?.binding.deviceId).toBe('U-ATT');
    }
  });

  it('names a session by the address agent-device keeps it under, and lists the addresses when it finds none', async () => {
    const scoped = [{ name: 'default', address: 'cwd:abc:default', device: { platform: 'ios', id: 'U-ATT', name: 'iPhone 17' } }];
    const byAddress = harness({ session: 'cwd:abc:default', externallyManaged: true });
    byAddress.fake.respond('sessions.list', () => scoped);
    expect((await byAddress.prepare()).workers?.[0]?.session).toBe('cwd:abc:default');
    const byName = harness({ session: 'default', externallyManaged: true });
    byName.fake.respond('sessions.list', () => scoped);
    await expect(byName.prepare()).rejects.toMatchObject({ message: expect.stringMatching(/\(open: "cwd:abc:default"\)/) });
  });

  it('checks the device E2E_DEVICE names against the session instead of driving another one', async () => {
    vi.stubEnv('E2E_DEVICE', 'iPhone Air');
    await expect(attached().prepare()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/not the configured device iPhone Air/) });
    vi.stubEnv('E2E_DEVICE', 'iPhone 17');
    const h = attached();
    expect((await h.prepare()).workers?.[0]?.binding.deviceId).toBe('U-ATT');
    // No local inventory: the session, not the pool, decides the device.
    expect(h.fake.methods()).toEqual(['sessions.list']);
  });

  it('leaves the session alone when the run is cancelled while it looks the session up, and keeps its claim until that lookup settles', async () => {
    const h = attached();
    const controller = new AbortController();
    const answer = deferred<unknown>();
    h.fake.respond('sessions.list', () => {
      controller.abort();
      return answer.promise;
    });
    await expect(h.prepare({ signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(owning(h)).toEqual([]);
    const other = attached();
    await expect(other.prepare({ targetName: 'ios-2' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    answer.resolve(LISTED);
    await vi.waitFor(async () => release(await other.prepare({ targetName: 'ios-2' })));
  });

  it('refuses a second target or launch on the same session while one holds it, and frees it when that one ends', async () => {
    const first = attached();
    const prepared = await first.prepare();
    const second = attached();
    await expect(second.prepare({ targetName: 'ios-2' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/already driven by another target or launch/) });
    // The same run's target reattaches, as its worker does in this process.
    await first.start({ worker: attachedWorker() });
    // A launch of its own run id, beside it, does not.
    const nested = attached();
    await expect(nested.start({ worker: null })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await first.worker.dispose(cleanup());
    await release(prepared);
    const after = await second.prepare({ targetName: 'ios-2' });
    await release(after);
    for (const h of [first, second, nested]) expect(owning(h)).toEqual([]);
  });

  it('keeps the claim until the provider released its lease', async () => {
    const releasing = deferred();
    const toy = provider(releasing.promise);
    const h = attached({ device: toy.impl });
    const prepared = await h.prepare();
    const disposing = release(prepared);
    const other = harness({ session: SESSION, externallyManaged: true, device: provider().impl });
    other.fake.respond('sessions.list', () => LISTED);
    await expect(other.prepare({ targetName: 'ios-2' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    releasing.resolve();
    await disposing;
    expect(toy.released).toHaveLength(1);
    await release(await other.prepare({ targetName: 'ios-2' }));
  });

  it('keeps the claim past the cleanup budget until the provider\'s release settles', async () => {
    const releasing = deferred();
    const toy = provider(releasing.promise);
    const h = attached({ device: toy.impl });
    const prepared = await h.prepare();
    // The deadline has passed: the dispose stops waiting on the release, which goes on.
    await expect(prepared.dispose!({ signal: AbortSignal.abort(), timeoutMs: 1 })).rejects.toMatchObject({ message: expect.stringMatching(/did not release device lease-0/) });
    const other = harness({ session: SESSION, externallyManaged: true, device: provider().impl });
    other.fake.respond('sessions.list', () => LISTED);
    await expect(other.prepare({ targetName: 'ios-2' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    releasing.resolve();
    await vi.waitFor(() => expect(toy.released).toHaveLength(1));
    await release(await other.prepare({ targetName: 'ios-2' }));
  });

  it('keeps the claim of a lookup that failed until its lease is given back', async () => {
    const releasing = deferred();
    const toy = provider(releasing.promise);
    const h = attached({ device: toy.impl }, []);
    const preparing = h.prepare();
    await vi.waitFor(() => expect(h.fake.methods()).toContain('sessions.list'));
    const other = harness({ session: SESSION, externallyManaged: true, device: provider().impl });
    other.fake.respond('sessions.list', () => LISTED);
    await expect(other.prepare({ targetName: 'ios-2' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    releasing.resolve();
    await expect(preparing).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/\(none is open\)/) });
    await vi.waitFor(async () => release(await other.prepare({ targetName: 'ios-2' })));
  });

  it('tells daemons apart the way the client reaches them', () => {
    const releases = [
      claimAttachment(SESSION, { daemon: { baseUrl: 'http://localhost:4310/rpc' } }, 'a'),
      // Two state directories are two local daemons.
      claimAttachment(SESSION, { client: { stateDir: '/tmp/daemon-a' } }, 'b'),
      claimAttachment(SESSION, { client: { stateDir: '/tmp/daemon-b' } }, 'c'),
    ];
    // One URL with or without a trailing slash is one daemon.
    expect(() => claimAttachment(SESSION, { daemon: { baseUrl: 'http://localhost:4310/rpc/' } }, 'd')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    expect(() => claimAttachment(SESSION, { client: { stateDir: '/tmp/daemon-a/' } }, 'e')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    // An empty daemon URL is the client's local daemon, named by its state directory.
    expect(() => claimAttachment(SESSION, { daemon: { baseUrl: '' }, client: { stateDir: '/tmp/daemon-a' } }, 'f')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    releases.push(claimAttachment(SESSION, { daemon: { baseUrl: '' }, client: { stateDir: '/tmp/daemon-c' } }, 'g'));
    for (const give of releases) {
      give();
      give();
    }
    claimAttachment(SESSION, { daemon: { baseUrl: 'http://localhost:4310/rpc/' } }, 'd')();
  });

  it('knows the default daemon by agent-device\'s default state directory, however a lease spells it', () => {
    vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', '');
    vi.stubEnv('AGENT_DEVICE_STATE_DIR', '');
    vi.stubEnv('HOME', homedir());
    const giveBack = claimAttachment(SESSION, {}, 'a');
    for (const stateDir of [path.join(homedir(), '.agent-device'), '~/.agent-device/', ' ']) {
      expect(() => claimAttachment(SESSION, { client: { stateDir } }, 'b')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    }
    giveBack();
  });

  it('knows a state directory by its real path, through a link or before it exists', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-attach-'));
    try {
      mkdirSync(path.join(root, 'real'));
      symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
      const giveBack = claimAttachment(SESSION, { client: { stateDir: path.join(root, 'real', 'state') } }, 'a');
      expect(() => claimAttachment(SESSION, { client: { stateDir: path.join(root, 'link', 'state') } }, 'b')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
      giveBack();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('shares its claims with every copy of the package loaded in the process', async () => {
    vi.resetModules();
    const copy = await import('../../src/pool.ts');
    expect(copy.claimAttachment).not.toBe(claimAttachment);
    const giveBack = claimAttachment(SESSION, { daemon: { baseUrl: 'http://localhost:4310' } }, 'a');
    expect(() => copy.claimAttachment(SESSION, { daemon: { baseUrl: 'http://localhost:4310' } }, 'b')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    giveBack();
    copy.claimAttachment(SESSION, { daemon: { baseUrl: 'http://localhost:4310' } }, 'b')();
  });

  it('leases one device from a provider, drives the session through its daemon, and releases the lease without closing the session', async () => {
    const toy = provider();
    const h = attached({ device: toy.impl });
    const prepared = await h.prepare({ maxWorkers: 2 });
    // The lease's own device id is the provider's to name: it is neither compared with agent-device's nor replaced by it.
    expect(prepared.workers?.map((worker) => worker.binding)).toEqual([{ leaseId: 'lease-0', daemon: { baseUrl: 'https://0.example' }, deviceId: 'cloud-device-0', session: SESSION }]);
    expect(h.connections.at(-1)).toMatchObject({ daemon: { baseUrl: 'https://0.example' } });

    const worker = harness({ session: SESSION, externallyManaged: true, device: toy.impl });
    worker.fake.respond('sessions.list', () => LISTED);
    await worker.start({ worker: prepared.workers![0]! });
    expect(worker.sessions).toEqual([SESSION]);
    expect(worker.connections).toEqual([prepared.workers![0]!.binding]);
    await worker.worker.dispose(cleanup(true));
    await release(prepared);
    expect(toy.released.map((lease) => lease.id)).toEqual(['lease-0']);
    for (const each of [h, worker]) expect(owning(each)).toEqual([]);

    // A session the leased daemon does not list fails the prepare, and the lease is still given back.
    const lost = provider();
    const missing = attached({ device: lost.impl }, []);
    await expect(missing.prepare()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/\(none is open\)/) });
    expect(lost.released.map((lease) => lease.id)).toEqual(['lease-0']);
    expect(owning(missing)).toEqual([]);
  });
});

describe('a worker on an attached session', () => {
  it('attaches without a boot, reports the session\'s device, and never closes it on dispose, reuse or not', async () => {
    for (const reuse of [undefined, true, false]) {
      const h = attached();
      await openHandle(h, { worker: attachedWorker() });
      expect(h.sessions).toEqual([SESSION]);
      expect(h.fake.methods()).toEqual(['sessions.list', 'apps.open']);
      expect(h.surface.boundDevice).toEqual({ session: SESSION, deviceId: 'U-ATT', deviceName: 'iPhone 17' });
      await h.handle.dispose(cleanup());
      await h.worker.dispose(cleanup(reuse));
      expect(owning(h)).toEqual([]);
    }
  });

  it('starts without prepare on the attached session, and fails cleanly when it is gone', async () => {
    const h = attached();
    await h.start({ worker: null });
    expect(h.sessions).toEqual([SESSION]);
    await h.worker.dispose(cleanup());
    const gone = attached({}, []);
    await expect(gone.start({ worker: null })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/no agent-device session "qa-session" is open/) });
    // The failed start gave its claim back.
    await attached().start({ worker: null });
    for (const each of [h, gone]) expect(owning(each)).toEqual([]);
  });

  it('refuses a second context and context.closeApp(), each of which would need the session ended or another device', async () => {
    const h = attached();
    await openHandle(h, { worker: attachedWorker() });
    await expect(h.worker.open({ signal: new AbortController().signal, onEvent: () => undefined })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(deviceOn(h.handle).closeApp()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/externally managed/) });
    expect(h.fake.methods()).not.toContain('apps.close');
    await h.worker.dispose(cleanup());
    expect(owning(h)).toEqual([]);
  });

  it('stops a recording a handle left running instead of resetting the session, fails the next open when that stop fails, and goes on once nothing records', async () => {
    const h = attached();
    let stops = 0;
    let stop: 'wedged' | 'none' | 'ok' = 'wedged';
    h.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') return { recording: 'started' };
      stops++;
      if (stop === 'wedged') throw new Error('recorder wedged');
      if (stop === 'none') throw new Error('no active recording');
      return { recording: 'stopped' };
    });
    await openHandle(h, { worker: attachedWorker() });
    await h.handle.artifacts!.startVideo!(operation());
    // The handle's own stop fails, so the recording is still marked when the next handle opens.
    await h.handle.dispose(cleanup());
    expect(stops).toBe(1);
    await expect(h.open()).rejects.toMatchObject({ message: expect.stringMatching(/recorder wedged/) });
    // A recording that ended on its own leaves nothing to stop: the open goes on.
    stop = 'none';
    await h.open();
    expect(stops).toBe(3);
    stop = 'ok';
    await h.handle.artifacts!.startVideo!(operation());
    // A recording still running when the worker ends is stopped, not reset with the session.
    await h.worker.dispose(cleanup());
    expect(stops).toBe(4);
    expect(owning(h)).toEqual([]);
  });

  it('never stops a recording whose start the daemon refused, such as the owner\'s own', async () => {
    const h = attached();
    h.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') throw new Error('recording already in progress');
      return { recording: 'stopped' };
    });
    await openHandle(h, { worker: attachedWorker() });
    await expect(h.handle.artifacts!.startVideo!(operation())).rejects.toThrow(/recording already in progress/);
    await h.handle.dispose(cleanup());
    await h.open();
    await h.worker.dispose(cleanup());
    expect(h.fake.calls.filter((call) => call.method === 'recording.record').map((call) => (call.args as { action: string }).action)).toEqual(['start']);
    expect(owning(h)).toEqual([]);
  });

  it('stops a recording at dispose only after a start still in flight settles', async () => {
    const h = attached();
    const started = deferred<{ recording: string }>();
    const order: string[] = [];
    let file = '';
    h.fake.respond('recording.record', (args) => {
      const { action, path: requested } = args as { action: string; path?: string };
      if (requested !== undefined) file = requested;
      // The video directory must still be there for the stop to write into.
      order.push(action === 'stop' && !existsSync(path.dirname(file)) ? 'stop into a removed directory' : action);
      return action === 'start' ? started.promise.then((result) => { order.push('started'); return result; }) : { recording: 'stopped' };
    });
    await openHandle(h, { worker: attachedWorker() });
    const controller = new AbortController();
    const starting = h.handle.artifacts!.startVideo!(operation(controller.signal));
    await vi.waitFor(() => expect(order).toEqual(['start']));
    // The start outlives its caller's budget; the device may still begin recording.
    controller.abort();
    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    const disposing = h.worker.dispose(cleanup());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['start']);
    started.resolve({ recording: 'started' });
    await disposing;
    expect(order).toEqual(['start', 'started', 'stop']);
    expect(owning(h)).toEqual([]);
  });
});

describe('recordings on an attached session', () => {
  /** Every `recording.record` action the scripted client saw, with the selection it carried. */
  const records = (h: Harness): unknown[] => h.fake.calls.filter((call) => call.method === 'recording.record').map((call) => call.args);

  it('carry no device selection, so a session the owner closed is refused instead of reopened, and the video dir outlives the stop', async () => {
    const h = attached();
    await openHandle(h, { worker: attachedWorker() });
    await h.handle.artifacts!.startVideo!(operation());
    const dir = path.dirname((records(h)[0] as { path: string }).path);
    let existed = false;
    h.fake.respond('recording.record', () => {
      existed = existsSync(dir);
      return { recording: 'stopped' };
    });
    await h.worker.dispose(cleanup());
    expect(existed).toBe(true);
    expect(records(h)).toEqual([expect.not.objectContaining({ platform: expect.anything() }), { action: 'stop' }]);
  });

  /** A harness whose every recording start hangs until `refuse` rejects it as agent-device does when the owner records. */
  async function refusingLate(): Promise<{ h: Harness; actions: string[]; refuse: () => void; giveUp: () => Promise<void> }> {
    const h = attached();
    const refused = deferred<never>();
    refused.promise.catch(() => undefined);
    const actions: string[] = [];
    h.fake.respond('recording.record', (args) => {
      actions.push((args as { action: string }).action);
      return refused.promise;
    });
    await openHandle(h, { worker: attachedWorker() });
    const controller = new AbortController();
    const starting = h.handle.artifacts!.startVideo!(operation(controller.signal));
    await vi.waitFor(() => expect(actions).toEqual(['start']));
    return {
      h,
      actions,
      refuse: () => refused.resolve(Promise.reject(new Error('recording already in progress'))),
      giveUp: async () => {
        controller.abort();
        await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
      },
    };
  }

  it('never stops a recording whose start the daemon refused after its caller gave up, at the handle\'s close', async () => {
    const { h, actions, refuse, giveUp } = await refusingLate();
    await giveUp();
    const closing = h.handle.dispose(cleanup());
    refuse();
    await closing;
    await h.worker.dispose(cleanup());
    expect(actions).toEqual(['start']);
    expect(owning(h)).toEqual([]);
  });

  it('never stops a recording whose start the daemon refused after its caller gave up, at the worker\'s end', async () => {
    const { h, actions, refuse, giveUp } = await refusingLate();
    await giveUp();
    const disposing = h.worker.dispose(cleanup());
    refuse();
    await disposing;
    expect(actions).toEqual(['start']);
    expect(owning(h)).toEqual([]);
  });

  it('never lets a test\'s own stop overtake a start still on its way that the daemon then refuses', async () => {
    const { h, actions, refuse, giveUp } = await refusingLate();
    await giveUp();
    // The runner stops the attempt's video with a fresh budget while the start is pending.
    const stopping = h.handle.artifacts!.stopVideo!(operation());
    await new Promise((resolve) => setTimeout(resolve, 10));
    refuse();
    await expect(stopping).resolves.toEqual([]);
    await h.worker.dispose(cleanup());
    expect(actions).toEqual(['start']);
  });

  it('keeps the video directory for a stop that waits on a start past the handle\'s cleanup budget', async () => {
    const h = attached();
    const accepted = deferred<{ recording: string }>();
    const seen: string[] = [];
    let file = '';
    h.fake.respond('recording.record', (args) => {
      const { action, path: requested } = args as { action: string; path?: string };
      if (requested !== undefined) file = requested;
      seen.push(action === 'stop' && !existsSync(path.dirname(file)) ? 'stop into a removed directory' : action);
      return action === 'start' ? accepted.promise : { recording: 'stopped' };
    });
    await openHandle(h, { worker: attachedWorker() });
    const controller = new AbortController();
    const starting = h.handle.artifacts!.startVideo!(operation(controller.signal));
    await vi.waitFor(() => expect(seen).toEqual(['start']));
    controller.abort();
    await expect(starting).rejects.toMatchObject({ code: 'CANCELLED' });
    // The handle closes past its budget while the start is still pending.
    await h.handle.dispose({ signal: AbortSignal.abort() });
    accepted.resolve({ recording: 'started' });
    await vi.waitFor(() => expect(seen).toEqual(['start', 'stop']));
    await h.worker.dispose(cleanup());
  });

  it('holds the claim past the worker\'s cleanup budget until its last stop settles', async () => {
    const h = attached();
    const stopped = deferred<{ recording: string }>();
    h.fake.respond('recording.record', (args) => ((args as { action: string }).action === 'start' ? { recording: 'started' } : stopped.promise));
    await openHandle(h, { worker: attachedWorker() });
    await h.handle.artifacts!.startVideo!(operation());
    await h.worker.dispose({ signal: AbortSignal.timeout(20) });
    const other = attached();
    await expect(other.start({ worker: null })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    stopped.resolve({ recording: 'stopped' });
    await vi.waitFor(async () => {
      await other.start({ worker: null });
    });
  });

  it('holds the claim past the worker\'s cleanup budget until a provider\'s recording stop settles', async () => {
    const stopped = deferred<void>();
    const impl: DeviceProvider = {
      name: 'toy-cloud',
      async acquire() {
        return { id: 'lease-0', daemon: { baseUrl: 'https://0.example' }, deviceId: 'cloud-device-0' };
      },
      async release() {},
      async record() {
        return {
          startedAt: new Date().toISOString(),
          async stop() {
            await stopped.promise;
            return { file: 'replay.mp4' };
          },
        };
      },
    };
    const runner = attached({ device: impl });
    const prepared = await runner.prepare();
    const worker = attached({ device: impl });
    await worker.start({ worker: prepared.workers![0]! });
    await worker.open();
    await worker.handle.artifacts!.startVideo!(operation());
    await worker.worker.dispose({ signal: AbortSignal.timeout(20) });
    await release(prepared);
    const lease = { daemon: { baseUrl: 'https://0.example' } };
    expect(() => claimAttachment(SESSION, lease, 'another run')).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    stopped.resolve();
    await vi.waitFor(() => claimAttachment(SESSION, lease, 'another run')());
  });

  it('holds the claim past the worker\'s cleanup budget until a device call its caller gave up on settles', async () => {
    const h = attached();
    await openHandle(h, { worker: attachedWorker() });
    // A screen read that hangs on the daemon, given up on by its caller, stays in flight.
    const answered = deferred<unknown>();
    h.fake.respond('capture.snapshot', () => answered.promise);
    const controller = new AbortController();
    const reading = h.handle.observe!({}, operation(controller.signal));
    controller.abort();
    await expect(reading).rejects.toMatchObject({ code: 'CANCELLED' });
    await h.worker.dispose(cleanup());
    const other = attached();
    await expect(other.start({ worker: null })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    answered.resolve({ nodes: [] });
    await vi.waitFor(async () => {
      await other.start({ worker: null });
    });
  });

  it('stops a recording without waiting on an unrelated command that outlived its budget', async () => {
    const h = attached();
    h.fake.respond('recording.record', () => ({ recording: 'stopped' }));
    await openHandle(h, { worker: attachedWorker() });
    await h.handle.artifacts!.startVideo!(operation());
    // A screen read that hangs on the daemon, given up on by its caller, stays in flight.
    h.fake.respond('capture.snapshot', () => new Promise(() => undefined));
    const controller = new AbortController();
    const reading = h.handle.observe!({}, operation(controller.signal));
    controller.abort();
    await expect(reading).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(h.handle.artifacts!.stopVideo!(operation(AbortSignal.timeout(1_000)))).resolves.toEqual([]);
    expect(h.fake.calls.filter((call) => call.method === 'recording.record').map((call) => (call.args as { action: string }).action)).toEqual(['start', 'stop']);
  });

  it('sends no second stop after one found nothing recording, and keeps the file of a recording a failed stop left running', async () => {
    const h = attached();
    let answer: 'none' | 'wedged' | 'stopped' = 'none';
    let file = '';
    h.fake.respond('recording.record', (args) => {
      const { action, path: requested } = args as { action: string; path?: string };
      if (requested !== undefined) file = requested;
      if (action === 'start') return { recording: 'started' };
      if (answer === 'stopped') return { recording: 'stopped' };
      throw new Error(answer === 'none' ? 'no active recording' : 'recorder wedged');
    });
    await openHandle(h, { worker: attachedWorker() });
    await h.handle.artifacts!.startVideo!(operation());
    await expect(h.handle.artifacts!.stopVideo!(operation())).rejects.toThrow(/no active recording/);
    await h.handle.dispose(cleanup());
    const stops = () => h.fake.calls.filter((call) => call.method === 'recording.record' && (call.args as { action: string }).action === 'stop').length;
    expect(stops()).toBe(1);
    // A stop that fails for another reason leaves the engine's recording running: its directory stays for the retry.
    await h.open();
    answer = 'wedged';
    await h.handle.artifacts!.startVideo!(operation());
    await h.handle.dispose(cleanup());
    expect(existsSync(path.dirname(file))).toBe(true);
    // The next open's stop goes through, and the directory goes with it.
    answer = 'stopped';
    await h.open();
    expect(existsSync(path.dirname(file))).toBe(false);
    await h.worker.dispose(cleanup());
  });

  it('removes the directory a failed stop kept when the worker ends, whether its last stop goes through or not', async () => {
    for (const last of ['stopped', 'wedged'] as const) {
      const h = attached();
      let answer: 'stopped' | 'wedged' = 'wedged';
      let file = '';
      h.fake.respond('recording.record', (args) => {
        const { action, path: requested } = args as { action: string; path?: string };
        if (requested !== undefined) file = requested;
        if (action === 'start') return { recording: 'started' };
        if (answer === 'stopped') return { recording: 'stopped' };
        throw new Error('recorder wedged');
      });
      await openHandle(h, { worker: attachedWorker() });
      await h.handle.artifacts!.startVideo!(operation());
      await h.handle.dispose(cleanup());
      expect(existsSync(path.dirname(file))).toBe(true);
      answer = last;
      await h.worker.dispose(cleanup());
      await vi.waitFor(() => expect(existsSync(path.dirname(file))).toBe(false));
    }
  });

  it('lets the next handle open once the owner closed the session a recording ran in', async () => {
    const h = attached();
    let gone = false;
    h.fake.respond('recording.record', (args) => {
      if ((args as { action: string }).action === 'start') return { recording: 'started' };
      if (gone) throw new AppError('SESSION_NOT_FOUND', 'named session not found');
      throw new Error('recorder wedged');
    });
    await openHandle(h, { worker: attachedWorker() });
    await h.handle.artifacts!.startVideo!(operation());
    await h.handle.dispose(cleanup());
    gone = true;
    await h.open();
    await h.worker.dispose(cleanup());
    expect(owning(h)).toEqual([]);
  });

  it('sends no start whose caller gave up before it went out, and stops nothing after', async () => {
    const h = attached();
    await openHandle(h, { worker: attachedWorker() });
    await expect(h.handle.artifacts!.startVideo!(operation(AbortSignal.abort()))).rejects.toMatchObject({ code: 'CANCELLED' });
    await h.worker.dispose(cleanup());
    expect(records(h)).toEqual([]);
  });
});

describe('runner-managed sessions', () => {
  it('still boot, prepare the runner, and close the sessions the engine opened', async () => {
    const h = harness({ session: 'qa' });
    h.fake.respond('devices.list', () => [{ platform: 'ios', id: 'U-17', name: 'iPhone 17', booted: true }]);
    const prepared = await h.prepare();
    expect(h.fake.methods()).toEqual(['devices.list', 'devices.boot', 'command.prepare']);
    await release(prepared);
    expect(h.fake.methods().at(-1)).toBe('sessions.close');
    await openHandle(h);
    await h.worker.dispose(cleanup());
    expect(h.fake.methods().filter((method) => method === 'sessions.close')).toHaveLength(2);
    expect(h.fake.methods()).not.toContain('sessions.list');
  });
});
