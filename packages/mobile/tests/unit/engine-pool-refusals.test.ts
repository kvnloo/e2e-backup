/**
 * A device agent-device refuses while `prepare` warms it, over a scripted
 * client: a slot on a device the pool discovered moves to the next free one,
 * keeps its device when the refusal ends with its command, or is dropped; a
 * device the config, `E2E_DEVICE`, or a lease names is never moved.
 */

import { AppError } from 'agent-device';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { obj, type EnginePrepareResult } from '@e2e-dev/core/engine';
import type { MobileWorkerData } from '../../src/bindings.ts';
import { buildEngine, mobileRuntime } from '../../src/engine.ts';
import { deviceOwner } from '../../src/session-lock.ts';
import { createFakeClient, type FakeClient } from '../helpers/fake-client.ts';
import { disposeHarnesses, harness, PROJECT_ROOT } from '../helpers/harness.ts';

/** Prepared runs `pool` made, given back after each test like a harness's. */
const runs: EnginePrepareResult<MobileWorkerData>[] = [];

/** Gives back every device the test's prepared runs hold, so the next case finds them free. */
async function reset(): Promise<void> {
  await disposeHarnesses();
  await Promise.all(runs.splice(0).map((run) => run.dispose?.({ signal: AbortSignal.timeout(5_000) })));
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await reset();
});

const device = (id: string, booted = true) => ({ platform: 'ios', id, name: id, booted });
const free = [device('A'), device('B'), device('C')];
const opened = (session = 's') => ({ session, appName: 'Settings', appBundleId: 'com.apple.Preferences', identifiers: {} });

/** The devices a run's workers drive, by id, as JSON. */
const ids = (...devices: readonly string[]): string => JSON.stringify(devices);

/** A prepare's outcome as a value: the devices bound, or `rejected: <message>`, so a slot that is not moved fails an assertion that names the case. */
const bound = (prepared: Promise<EnginePrepareResult<MobileWorkerData>>): Promise<string> =>
  prepared.then(
    (result) => ids(...(result.workers ?? []).map((worker) => worker.binding.deviceId ?? worker.binding.device ?? '')),
    (error: unknown) => `rejected: ${(error as Error).message}`,
  );

/** One scripted client per session, as agent-device gives each its own, so a dispose is read by the sessions it closed. */
function pool(script: (fake: FakeClient, session: string) => void) {
  const clients: [string, FakeClient][] = [];
  const engine = buildEngine(
    mobileRuntime({ platform: 'ios' }, (session) => {
      const fake = createFakeClient({ 'apps.open': () => opened(session) });
      script(fake, session);
      clients.push([session, fake]);
      return fake.client;
    }),
  );
  let last: EnginePrepareResult<MobileWorkerData> | undefined;
  return {
    clients,
    prepare: (maxWorkers: number, onNotice: (line: string) => void = () => undefined) =>
      bound(
        engine
          .prepare!({
            runId: 'run-1',
            targetName: 'ios',
            app: { declared: obj({ bundleId: 'Settings' }) },
            projectRoot: PROJECT_ROOT,
            headed: false,
            maxWorkers,
            signal: new AbortController().signal,
            onNotice,
          })
          .then((result) => {
            last = result;
            runs.push(result);
            return result;
          }),
      ),
    closed: async (): Promise<string[]> => {
      await last?.dispose?.({ signal: new AbortController().signal });
      return clients.flatMap(([session, fake]) => fake.methods().filter((method) => method === 'sessions.close').map(() => session)).toSorted();
    },
    calls: (method: string) => clients.flatMap(([, fake]) => fake.calls.filter((call) => call.method === method).map((call) => (call.args as { udid?: string }).udid)),
  };
}

const refuse = (refusal: (id: string) => AppError, refused: readonly string[], answer: unknown = {}) => (args: unknown) => {
  const id = (args as { udid?: string }).udid ?? '?';
  if (refused.includes(id)) throw refusal(id);
  return answer;
};

const NONE_FREE = 'no other ios device in the pool is free for worker slot 0: boot another one, or name a free device';

describe('a short-lived agent-device claim', () => {
  // agent-device 0.21.41 claims a device for the length of one command (prepare, install, push) as
  // `transient:<command>`, refused like a live owner. Another host's runner start holds such a claim while this one
  // starts its own, so the slot moves when another device is free. That claim ends with the command, so with none
  // free the slot keeps its device and the worker's start finds it free.
  const transient = (command: string): AppError =>
    new AppError('DEVICE_IN_USE', `ios device A is owned by session "transient:${command}" in workspace "/elsewhere".`, {
      reason: 'DEVICE_CLAIM_LIVE_OWNER',
      owner: { session: `transient:${command}`, workspace: '/elsewhere', stateDir: '/elsewhere/.agent-device' },
      dispatched: 'no',
    });

  it('keeps a device a short-lived command refused after the boot when none other is free, and the worker starts on it', async () => {
    for (const [method, command] of [['command.prepare', 'install'], ['apps.open', 'install'], ['command.prepare', 'prepare']] as const) {
      const h = harness({ device: undefined });
      h.fake.respond('devices.list', () => [device('A')]);
      let refused = 0;
      h.fake.respond(method, () => {
        if (refused++ === 0) throw transient(command);
        return method === 'apps.open' ? opened() : {};
      });
      const lines: string[] = [];
      const prepared = h.prepare({ onNotice: (line) => void lines.push(line) });
      const { workers } = await prepared;
      expect(await bound(prepared), `${method} refused by transient:${command}`).toBe(ids('A'));
      expect(lines, lines.join(' | ')).toContain(`slot 0 keeps A: no other device is free, and the claim ends with its command, so the worker's start tries it again`);
      await h.start({ worker: workers![0]! });
      await reset();
    }
  });

  it('moves a device a short-lived command refused to the next free one, past a shut-down one', async () => {
    for (const method of ['command.prepare', 'apps.open'] as const) {
      const h = harness({ device: undefined });
      h.fake.respond('devices.list', () => [device('A'), device('Z', false), device('B')]);
      h.fake.respond(method, (args) => {
        if ((args as { udid?: string }).udid === 'A') throw transient('prepare');
        return method === 'apps.open' ? opened() : {};
      });
      const prepared = h.prepare();
      expect(await bound(prepared), `${method} refused by transient:prepare, B free`).toBe(ids('B'));
      // The refused device's claim was given back when its slot moved, not held for the rest of the run.
      expect(deviceOwner('A'), method).toBeUndefined();
      expect(deviceOwner('B')?.pid, method).toBe(process.pid);
      // The worker starts from the device prepare handed back, so it boots B, not A.
      await h.start({ worker: (await prepared).workers![0]! });
      expect(h.fake.lastArgs('devices.boot'), method).toMatchObject({ udid: 'B' });
      await reset();
    }

    // A boot it refused still moves the slot: another free device costs nothing.
    const busy = harness({ device: undefined });
    busy.fake.respond('devices.list', () => [device('A'), device('B')]);
    let bootRefused = 0;
    busy.fake.respond('devices.boot', () => {
      if (bootRefused++ === 0) throw transient('prepare');
      return {};
    });
    expect(await bound(busy.prepare()), 'devices.boot refused by transient:prepare').toBe(ids('B'));
    await reset();

    // With no other device free, a refused boot ends the run: the slot never booted, so nothing waits for it.
    // A shut-down device is no free one: the slot does not move to Z.
    const alone = harness({ device: undefined });
    alone.fake.respond('devices.list', () => [device('A'), device('Z', false)]);
    alone.fake.respond('devices.boot', () => {
      throw transient('prepare');
    });
    expect(await bound(alone.prepare())).toBe(`rejected: boot failed: ios device A is owned by session "transient:prepare" in workspace "/elsewhere"; ${NONE_FREE}`);
  });

  it('with two slots and nothing else free, keeps a device refused after the boot and drops a slot whose boot was refused', async () => {
    for (const [method, kept] of [
      ['command.prepare', ids('A', 'B')],
      ['apps.open', ids('A', 'B')],
      ['devices.boot', ids('B')],
    ] as const) {
      const pair = harness({ device: undefined });
      pair.fake.respond('devices.list', () => [device('A'), device('B')]);
      pair.fake.respond(method, (args) => {
        if ((args as { udid?: string }).udid === 'A') throw transient('prepare');
        return method === 'apps.open' ? opened() : {};
      });
      expect(await bound(pair.prepare({ maxWorkers: 2 })), `${method} refused by transient:prepare, two slots`).toBe(kept);
      await reset();
    }
  });
});

describe('a device another agent-device session takes between the inventory and the warm-up', () => {
  // agent-device 0.21.41 refuses a device another live session holds in three shapes: a claim names the holder in
  // `owner.session`, a session of the same daemon in `session` with no reason, and a workspace session in `session`.
  // Past 50 refusals it reports a loop instead, so a retry that never ends fails an assertion rather than the run.
  let refusals = 0;
  afterEach(() => {
    refusals = 0;
  });
  const looped = (): AppError | undefined => (++refusals > 50 ? new AppError('COMMAND_FAILED', 'looped on a refused device') : undefined);
  const claimed = (id: string, session = 'e2e-other'): AppError =>
    looped() ??
    new AppError('DEVICE_IN_USE', `ios device ${id} is owned by session "${session}" in workspace "/w".`, {
      reason: 'DEVICE_CLAIM_LIVE_OWNER',
      owner: { session, workspace: '/w' },
      hint: `Inspect the owner with: agent-device device status --platform ios --udid ${id}`,
      dispatched: 'no',
    });
  const inSession = (id: string): AppError =>
    looped() ?? new AppError('DEVICE_IN_USE', 'Device is already in use by session "e2e-other".', { session: 'e2e-other', deviceId: id, dispatched: 'no' });
  const inWorkspace = (id: string): AppError =>
    looped() ??
    new AppError('DEVICE_IN_USE', 'Device is already in use by workspace session "e2e-other".', {
      reason: 'WORKSPACE_SESSION_SCOPE_CONFLICT',
      session: 'e2e-other',
      deviceId: id,
      dispatched: 'no',
    });

  it('moves a discovered slot refused at the boot, the runner start, or the open, and closes every session it opened', async () => {
    for (const [method, refusal] of [['devices.boot', claimed], ['command.prepare', inSession], ['apps.open', inSession], ['apps.open', inWorkspace]] as const) {
      const h = pool((fake, session) => {
        fake.respond('devices.list', () => free);
        fake.respond(method, refuse(refusal, ['A'], method === 'apps.open' ? opened(session) : {}));
      });
      const lines: string[] = [];
      expect(await h.prepare(1, (line) => lines.push(line)), method).toBe(ids('B'));
      expect(lines, method).toContain('A is held by agent-device session "e2e-other"; trying the next free device');
      expect(lines, method).toContain('slot 0 drives B instead');
      // A's session was opened by the warm-up too, so the dispose closes it along with B's.
      expect(await h.closed(), method).toEqual(['e2e-A', 'e2e-B']);
    }
  });

  it('closes a moved slot\'s session while it still holds the device, so the dispose never closes a session another run resumed there', async () => {
    for (const [method, refusal] of [['devices.boot', claimed], ['apps.open', inSession]] as const) {
      const closes: string[] = [];
      const h = pool((fake, session) => {
        fake.respond('devices.list', () => free);
        fake.respond(method, refuse(refusal, ['A'], method === 'apps.open' ? opened(session) : {}));
        fake.respond('sessions.close', () => {
          closes.push(`${session} ${deviceOwner(session.replace(/^e2e-/, ''))?.pid === process.pid ? 'held' : 'free'}`);
          return {};
        });
      });
      expect(await h.prepare(1), method).toBe(ids('B'));
      expect(closes, method).toEqual(['e2e-A held']);
      expect(deviceOwner('A'), method).toBeUndefined();
      // Another run now resumes `e2e-A` on the freed device: this run's dispose closes only what it still drives.
      expect(await h.closed(), method).toEqual(['e2e-A', 'e2e-B']);
      expect(closes, method).toEqual(['e2e-A held', 'e2e-B held']);
    }
  });

  it('moves a slot to a device no other slot drives, a free one over one another session holds, and resumes its own', async () => {
    // Two slots, the second refused: the first keeps the device it opened, and the next inventory, which lists the
    // first slot's device first, gives the second one a device no slot drives.
    let inventories = 0;
    const second = pool((fake) => {
      fake.respond('devices.list', () => (++inventories === 1 ? free : [free[0], free[2], free[1]]));
      fake.respond('devices.boot', refuse(claimed, ['B']));
    });
    expect(await second.prepare(2)).toBe(ids('A', 'C'));
    expect(second.calls('apps.open')).toEqual(['A', 'C']);
    expect(await second.closed()).toEqual(['e2e-A', 'e2e-B', 'e2e-C']);

    // Two slots, the first refused: it skips the device the second slot was bound to.
    const first = pool((fake) => {
      fake.respond('devices.list', () => free);
      fake.respond('devices.boot', refuse(claimed, ['A']));
    });
    expect(await first.prepare(2)).toBe(ids('C', 'B'));
    await reset();

    // The next inventory lists a device another session holds ahead of a free one: the slot takes the free one.
    let foreignLists = 0;
    const foreign = harness({ device: undefined });
    foreign.fake.respond('devices.list', () => (++foreignLists === 1 ? free : [device('A'), { ...device('B'), claimedBy: { session: 't3-holder', workspace: '/elsewhere' } }, device('C')]));
    foreign.fake.respond('devices.boot', refuse(claimed, ['A']));
    expect(await bound(foreign.prepare())).toBe(ids('C'));
    await reset();

    // A device held under the session named after it is the run's own: the slot moves onto it.
    const own = harness({ device: undefined });
    own.fake.respond('devices.list', () => [device('A'), { ...device('B'), claimedBy: { session: 'e2e-B', workspace: '/project' } }]);
    own.fake.respond('devices.boot', refuse(claimed, ['A']));
    expect(await bound(own.prepare())).toBe(ids('B'));
  });

  it('never moves a device the config, E2E_DEVICE, or a lease names, nor a slot no device was found for', async () => {
    // Refused at boot they fail; refused at the open or the runner start they are left to the first test.
    const lease = {
      name: 'toy-cloud',
      acquire: async (request: { slot: number }) => ({ id: `lease-${request.slot}`, daemon: { baseUrl: 'https://0.example' }, deviceId: 'A' }),
      release: async () => undefined,
    };
    for (const configured of ['A', lease] as const) {
      const atBoot = harness({ device: configured });
      atBoot.fake.respond('devices.boot', () => {
        throw claimed('A');
      });
      expect(await bound(atBoot.prepare())).toMatch(/^rejected: boot failed: ios device A is owned by session/);
      // A configured name is read against the inventory to bind it and to learn its id; no further read looks for a replacement.
      expect(atBoot.fake.methods().filter((method) => method === 'devices.list').length).toBeLessThanOrEqual(2);
      await reset();
    }
    // So is the device E2E_DEVICE names over a target that names none, even with another one free.
    vi.stubEnv('E2E_DEVICE', 'A');
    for (const method of ['apps.open', 'command.prepare'] as const) {
      const pinned = harness({ device: undefined });
      pinned.fake.respond('devices.list', () => free);
      pinned.fake.respond(method, () => {
        throw inSession('A');
      });
      // `A` is a listed device id, so it binds as that id; the one inventory read matches it and no second one moves it.
      expect(await bound(pinned.prepare()), method).toBe(ids('A'));
      expect(pinned.fake.methods().filter((call) => call === 'devices.list'), method).toHaveLength(1);
      await reset();
    }
    vi.unstubAllEnvs();
    for (const configured of ['A', lease, undefined] as const) {
      for (const [method, left] of [['apps.open', /did not open \(open Settings failed: Device is already in use/], ['command.prepare', /automation runner not prepared \(.*Device is already in use/]] as const) {
        const h = harness({ device: configured });
        h.fake.respond('devices.list', () => []);
        h.fake.respond(method, () => {
          throw inSession('A');
        });
        const lines: string[] = [];
        expect(await bound(h.prepare({ onNotice: (line) => lines.push(line) })), method).not.toMatch(/^rejected/);
        expect(lines.some((line) => left.test(line)), `${method}: ${lines.join(' | ')}`).toBe(true);
        await reset();
      }
    }
  });

  it('keeps the error of a claim awaiting recovery or one agent-device cannot verify, and of a refusal that names no holder', async () => {
    // A claim whose owner is dead and awaits recovery, or one agent-device cannot verify, is not a race, even when it
    // names its owner: its own error and advice stand.
    for (const reason of ['DEVICE_CLAIM_RECOVERY_PENDING', 'DEVICE_CLAIM_OWNER_UNCERTAIN']) {
      const stale = harness({ device: undefined });
      stale.fake.respond('devices.list', () => free);
      stale.fake.respond('devices.boot', () => {
        throw new AppError('DEVICE_IN_USE', 'ios device A is owned by session "e2e-gone" in workspace "/w".', {
          reason,
          owner: { session: 'e2e-gone', workspace: '/w' },
          dispatched: 'no',
        });
      });
      expect(await bound(stale.prepare()), reason).toBe('rejected: boot failed: ios device A is owned by session "e2e-gone" in workspace "/w".');
      await reset();
    }

    // A refusal that names a session but is not DEVICE_IN_USE (a session bound to another device) names no holder:
    // the open is logged and left to the first test, and the slot keeps its device.
    const rebound = harness({ device: undefined });
    rebound.fake.respond('devices.list', () => free);
    rebound.fake.respond('apps.open', () => {
      throw new AppError('INVALID_ARGS', 'Session "e2e-other" is already bound to A, but this request selected B.', { session: 'e2e-other' });
    });
    const reboundLines: string[] = [];
    expect(await bound(rebound.prepare({ onNotice: (line) => reboundLines.push(line) }))).toBe(ids('A'));
    expect(reboundLines.some((line) => line.includes('did not open')), reboundLines.join(' | ')).toBe(true);
    await reset();

    // Any other boot failure is not a reason to move: it fails as before, after one inventory.
    // Past 50 inventories it fails there, outside the retry, so a retry that never ends fails an assertion.
    const broken = harness({ device: undefined });
    let brokenInventories = 0;
    broken.fake.respond('devices.list', () => {
      if (++brokenInventories > 50) throw new AppError('COMMAND_FAILED', 'looped on a failed boot');
      return free;
    });
    broken.fake.respond('devices.boot', () => {
      throw new AppError('COMMAND_FAILED', 'simctl boot failed');
    });
    expect(await bound(broken.prepare())).toBe('rejected: boot failed: simctl boot failed');
    expect(brokenInventories).toBe(1);
  });

  it('moves a slot refused by a session of the same daemon whatever its name, and fails like any other holder with nothing free', async () => {
    const oddlyNamed = (id: string): AppError => new AppError('DEVICE_IN_USE', 'Device is already in use by session "transient:smoke-0".', { session: 'transient:smoke-0', deviceId: id, dispatched: 'no' });
    const smoke = harness({ device: undefined });
    smoke.fake.respond('devices.list', () => free);
    smoke.fake.respond('apps.open', refuse(oddlyNamed, ['A'], opened()));
    expect(await bound(smoke.prepare())).toBe(ids('B'));
    await reset();
    const smokeAlone = harness({ device: undefined });
    smokeAlone.fake.respond('devices.list', () => [device('A')]);
    smokeAlone.fake.respond('apps.open', refuse(oddlyNamed, ['A'], opened()));
    expect(await bound(smokeAlone.prepare())).toBe(`rejected: open Settings failed: Device is already in use by session "transient:smoke-0"; ${NONE_FREE}`);
  });

  it('drops a slot no other device is free for while others remain, and each worker resumes the session its device warmed with', async () => {
    // Two slots on the only two devices, a live session takes the first one's at the open: the other slot's device is
    // not free for it, so the slot is dropped and the run goes on with one worker, on B under B's session.
    const pair = harness({ device: undefined });
    pair.fake.respond('devices.list', () => [device('A'), device('B')]);
    pair.fake.respond('apps.open', refuse(inSession, ['A'], opened()));
    const pairLines: string[] = [];
    const paired = pair.prepare({ maxWorkers: 2, onNotice: (line) => pairLines.push(line) });
    expect(await bound(paired)).toBe(ids('B'));
    expect(pairLines).toContain('no other device is free for slot 0; the run goes on with 1 worker(s)');
    await pair.start({ worker: (await paired).workers![0]! });
    expect(pair.fake.lastArgs('devices.boot')).toMatchObject({ udid: 'B' });
    expect(pair.sessions.at(-1)).toBe('e2e-B');
    await reset();

    // Whichever slot is dropped, each device warms under its own session, and every session the warm-up opened is
    // closed once.
    for (const [lost, kept] of [[['A'], ids('B', 'C')], [['B'], ids('A', 'C')], [['C'], ids('A', 'B')]] as const) {
      const h = pool((fake, session) => {
        fake.respond('devices.list', () => free);
        fake.respond('apps.open', refuse(inSession, lost, opened(session)));
      });
      expect(await h.prepare(3), `lost ${lost.join()}`).toBe(kept);
      const warmedAs = h.clients.flatMap(([session, fake]) => fake.calls.filter((call) => call.method === 'apps.open').map((call) => [session, (call.args as { udid?: string }).udid]));
      expect(warmedAs, `lost ${lost.join()}`).toEqual([['e2e-A', 'A'], ['e2e-B', 'B'], ['e2e-C', 'C']]);
      expect(await h.closed(), `lost ${lost.join()}`).toEqual(['e2e-A', 'e2e-B', 'e2e-C']);
    }

    // B still holds its own session from an earlier run, which agent-device lets only that session use: when A is
    // taken and slot 0 dropped, B warms under it.
    const resumed = pool((fake, session) => {
      fake.respond('devices.list', () => [device('A'), { ...device('B'), claimedBy: { session: 'e2e-B' } }]);
      fake.respond('apps.open', (args) => {
        const id = (args as { udid?: string }).udid;
        if (id === 'A') throw inSession('A');
        if (id === 'B' && session !== 'e2e-B') throw claimed('B', 'e2e-B');
        return opened(session);
      });
    });
    expect(await resumed.prepare(2)).toBe(ids('B'));
    await reset();

    // A slot dropped and then taken again moves on: A is taken with nothing free, so slot 0 is dropped; B, now slot
    // 0, is taken too, and C, free by the next inventory, takes over.
    let listed = 0;
    const shifted = pool((fake, session) => {
      fake.respond('devices.list', () => (++listed <= 2 ? [device('A'), device('B')] : [device('A'), device('B'), device('C')]));
      fake.respond('apps.open', refuse(inSession, ['A', 'B'], opened(session)));
    });
    expect(await shifted.prepare(2)).toBe(ids('C'));
  });

  it('fails with the last refusal when no device is left, and never reads a failed inventory as nothing free', async () => {
    // An inventory that fails after a refusal is the error: it never reads as "nothing free", which would drop a slot.
    let inventories = 0;
    const blind = pool((fake, session) => {
      fake.respond('devices.list', () => {
        if (++inventories > 1) throw new AppError('COMMAND_FAILED', 'simctl list failed');
        return [device('A'), device('B')];
      });
      fake.respond('apps.open', refuse(inSession, ['A'], opened(session)));
    });
    expect(await blind.prepare(2)).toMatch(/^rejected: .*simctl list failed/);
    await reset();

    // With no slot left, the run fails with the holder rather than starting a worker on a device another session holds.
    const none = harness({ device: undefined });
    none.fake.respond('devices.list', () => [device('A'), device('B')]);
    none.fake.respond('apps.open', refuse(inSession, ['A', 'B'], opened()));
    expect(await bound(none.prepare({ maxWorkers: 2 }))).toBe(`rejected: open Settings failed: Device is already in use by session "e2e-other"; ${NONE_FREE}`);
    await reset();

    // Another project's run holds A under the session named after it, which the inventory reads as this run's: once
    // refused, A counts as held, and with nothing else free agent-device's refusal is the error.
    const elsewhere = harness({ device: undefined });
    elsewhere.fake.respond('devices.list', () => [{ ...device('A'), claimedBy: { session: 'e2e-A', workspace: '/other' } }]);
    elsewhere.fake.respond('devices.boot', () => {
      throw claimed('A', 'e2e-A');
    });
    await expect(elsewhere.prepare()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringMatching(/^boot failed: ios device A is owned by session "e2e-A" in workspace "\/w"\..*; no other ios device in the pool is free for worker slot 0: /),
      cause: expect.objectContaining({ message: expect.stringMatching(/^boot failed: ios device A is owned by session "e2e-A"/) }),
    });
    expect(elsewhere.fake.methods().filter((method) => method === 'devices.boot')).toHaveLength(1);
    await reset();

    // Every free device taken in turn, or every device gone from the next inventory: the last refusal is the error,
    // with its holder, workspace and advice, and is its cause.
    for (const after of [free, []]) {
      let lists = 0;
      const taken = harness({ device: undefined });
      taken.fake.respond('devices.list', () => (++lists === 1 ? free : after));
      taken.fake.respond('devices.boot', (args) => {
        throw claimed((args as { udid?: string }).udid ?? '?');
      });
      const last = after.length === 0 ? 'A' : 'C';
      await expect(taken.prepare()).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringMatching(
          new RegExp(`^boot failed: ios device ${last} is owned by session "e2e-other" in workspace "/w"\\. Hint: Inspect the owner with: agent-device device status --platform ios --udid ${last}; no other ios device in the pool is free for worker slot 0: `),
        ),
        cause: expect.objectContaining({ message: expect.stringMatching(new RegExp(`^boot failed: ios device ${last} is owned by`)) }),
      });
      await reset();
    }
  });
});
