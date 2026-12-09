/**
 * The devices one target drives: one simulator or emulator per worker, each
 * under an agent-device session named after the device (`e2e-<deviceId>`),
 * so a later run on the same device resumes the session this one warmed. A
 * named `device` is a pool of one and a list a pool of many; with no
 * `device` the pool is every booted device of the platform no other session
 * holds, discovered in `prepare`; `E2E_DEVICE` (`e2e run --device`) narrows a
 * local pool to one device; a `DeviceProvider` leases one hosted device per
 * worker instead. Each is a `DeviceSource`.
 *
 * `prepare` binds one device per worker, claims that device's live-owner
 * lock (`session-lock.ts`) so a concurrent run or a nested `launch()` picks
 * another device, warms each once per run before any worker exists, and
 * hands each worker its `MobileWorkerData`. What `prepare` returns closes the
 * sessions it warmed, releases the locks, and releases what the source
 * acquired. A worker that opens a second handle takes another free device
 * with `acquire`.
 */

import { randomUUID } from 'node:crypto';
import type { DeviceBootOptions } from 'agent-device';
import { ConfigurationError, EngineError, obj, type EnginePrepareResult } from '@e2e-dev/core/engine';
import type { MobileApp } from './app.ts';
import {
  deviceLabel,
  deviceLockKey,
  deviceSelection,
  pinnedApp,
  readsAsDeviceId,
  type DeviceSelection,
  type DeviceSource,
  type MobileWorkerData,
  type PoolFinishInfo,
  type PoolPrepareInfo,
  type PreparedRunLedger,
  type SlotBinding,
} from './bindings.ts';
import { deviceHolder, isNoSession, isRunnerFailure, isShortLivedClaim, message, runCommand } from './errors.ts';
import type { AgentDeviceClient, MobileOptions, MobilePlatform, ClientFactory } from './options.ts';
import { asDeviceProvider, LeasedDevices, type RecordingDeviceProvider } from './provider.ts';
import { claimDevice, deviceOwner, lockToken, releaseDevice } from './session-lock.ts';

/** The environment variable `e2e run --device` sets: the one local device a run drives. */
const DEVICE_VARIABLE = 'E2E_DEVICE';
/** How long a `prepare` that failed part-way has to give back what it took: no dispose follows to give a budget. */
const FAILED_PREPARE_RELEASE_MS = 30_000;

/**
 * The request `boot` takes for a selection. One that names no device asks
 * agent-device to pick among several shut-down matches (mobile over TV, newest
 * OS, then name order) instead of failing with `AMBIGUOUS_MATCH`; several
 * booted matches still fail.
 */
export function bootRequest(selection: DeviceSelection): DeviceSelection & Pick<DeviceBootOptions, 'pick'> {
  const named = selection.device ?? selection.udid ?? selection.serial;
  return named === undefined ? { ...selection, pick: 'newest' } : selection;
}

/** A device as agent-device's inventory lists it, with the agent-device session that holds it, when one does. */
interface ListedDevice {
  readonly id: string;
  readonly name: string;
  readonly booted: boolean;
  readonly claimedBy?: string | undefined;
}

/** Lists the platform's devices, booted or not, in agent-device's inventory order. */
type DeviceInventory = (signal: AbortSignal) => Promise<ListedDevice[]>;

/** The devices of `platform` agent-device's inventory lists through `client`, in its order. */
export async function listDevices(client: AgentDeviceClient, platform: MobilePlatform, signal: AbortSignal): Promise<ListedDevice[]> {
  const inventory: unknown = await runCommand('devices', () => client.devices.list({ platform }), signal);
  if (!Array.isArray(inventory)) return [];
  return inventory
    .filter(
      (device): device is { id: string; name?: unknown; booted?: unknown; claimedBy?: { session?: unknown } } =>
        typeof device === 'object' &&
        device !== null &&
        (device as { platform?: unknown }).platform === platform &&
        typeof (device as { id?: unknown }).id === 'string',
    )
    .map((device) => {
      const claimedBy = device.claimedBy?.session;
      return obj({
        id: device.id,
        name: typeof device.name === 'string' ? device.name : device.id,
        booted: device.booted === true,
        claimedBy: typeof claimedBy === 'string' ? claimedBy : undefined,
      });
    });
}

/**
 * The bindings for device strings from the config, in order. agent-device
 * matches a `device` name against device names only, so an entry equal to a
 * listed device's id (case aside) binds as that id: a physical iPhone's
 * hardware UDID or an Android phone's adb serial, which tells apart two
 * phones of the same model and name. Every other entry stays a name. A
 * shut-down Android AVD is listed under its AVD name, so its id is no serial
 * and it stays a name that agent-device boots. Entries that already read as
 * a simulator UDID or an emulator serial need no listing, so `list` is not
 * called for them.
 */
export async function bindConfiguredDevices(
  devices: readonly string[],
  platform: MobilePlatform,
  list: () => Promise<readonly ListedDevice[]>,
): Promise<SlotBinding[]> {
  if (devices.every(readsAsDeviceId)) return devices.map((device) => ({ device }));
  const ids = new Map(
    (await list())
      .filter((device) => device.booted || platform !== 'android')
      .map((device) => [device.id.toLowerCase(), device.id]),
  );
  return devices.map((device) => {
    const id = ids.get(device.toLowerCase());
    return id === undefined ? { device } : { deviceId: id };
  });
}

/**
 * `binding` selecting the device by `deviceId` instead of its name. The key
 * is dropped, never left `undefined`: a binding is worker data, which crosses
 * as JSON and refuses an `undefined` value.
 */
function byId(binding: SlotBinding, deviceId: string): SlotBinding {
  const { device: _name, ...rest } = binding;
  return { ...rest, deviceId };
}

/** Whether the `device` option names a pool of devices rather than one device or a provider. */
export function isDeviceList(device: unknown): device is readonly string[] {
  return Array.isArray(device);
}

/** A device name from the `device` option; a blank one would select no device, and the daemon would refuse several booted ones as ambiguous. */
function namedDevice(device: unknown): string {
  if (typeof device !== 'string' || device.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `device` names a simulator, emulator, or phone by name, UDID, or serial, and must not be blank; omit it to use every booted one');
  }
  return device;
}

/** The id a binding's session is named after: the device's id, else the name it was configured by. */
function deviceKey(binding: SlotBinding): string | undefined {
  return binding.deviceId ?? binding.device;
}

/** Whether a binding drives a device on this machine's own daemon, rather than a provider's lease. */
function isLocal(binding: SlotBinding): boolean {
  return binding.daemon === undefined && binding.client === undefined && binding.leaseId === undefined;
}

/** A local source that can list every device it may drive, for `replace` and `acquire`. */
interface LocalSource extends DeviceSource {
  /** Every device the source may drive, in preference order, but those `taken` names. */
  candidates(signal: AbortSignal, taken: ReadonlySet<string>): Promise<readonly SlotBinding[]>;
}

/**
 * The devices named in the config, bound in order, as many as the run has
 * slots, each a name or the id `bindConfiguredDevices` resolves it to. A
 * failed listing fails `prepare`, as discovery does. A device another run
 * holds is replaced by a later entry the run did not bind.
 */
class ConfiguredDevices implements LocalSource {
  readonly size: number;

  constructor(
    private readonly devices: readonly string[],
    private readonly platform: MobilePlatform,
    private readonly inventory: DeviceInventory,
  ) {
    this.size = devices.length;
  }

  async bind(info: PoolPrepareInfo): Promise<readonly SlotBinding[]> {
    return bindConfiguredDevices(this.devices.slice(0, Math.min(info.slots, this.size)), this.platform, () => this.inventory(info.signal));
  }

  async candidates(signal: AbortSignal, taken: ReadonlySet<string>): Promise<readonly SlotBinding[]> {
    const bindings = await bindConfiguredDevices(this.devices, this.platform, () => this.inventory(signal));
    return bindings.filter((binding) => !taken.has(deviceKey(binding) ?? ''));
  }
}

/**
 * Every booted device of the platform no other agent-device session holds, as
 * many as the run has slots; with none booted, one slot that boots a shut-down
 * simulator or emulator agent-device picks. A device held by a session named
 * after it stays in the pool: that is the session this engine resumes.
 */
class BootedDevices implements LocalSource {
  constructor(
    private readonly platform: MobilePlatform,
    private readonly inventory: DeviceInventory,
    private readonly ownSession: (device: ListedDevice) => boolean,
  ) {}

  async bind(info: PoolPrepareInfo): Promise<readonly SlotBinding[]> {
    const booted = await this.booted(info.signal);
    const held = this.held(booted, new Set());
    const chosen = booted.filter((device) => !held.includes(device)).slice(0, info.slots);
    const heldBy = held.map((device) => `${device.name} by session "${device.claimedBy}"`).join(', ');
    if (chosen.length === 0 && held.length > 0) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `every booted ${this.platform} device is held by another agent-device session (${heldBy}); boot another one, close a holding session, or name the device in the target's \`device\` option`,
        { retryable: false },
      );
    }
    if (chosen.length === 0) {
      info.log(`no booted ${this.platform} device; agent-device boots a shut-down one (iPhone over iPad over Apple TV on iOS, phone or tablet over TV on Android, then newest OS, then name)`);
      return [{}];
    }
    const skipped = held.length === 0 ? '' : `, skipping ${held.length} held by another agent-device session (${heldBy})`;
    info.log(`${booted.length} booted ${this.platform} device(s)${skipped}; driving ${chosen.length}: ${chosen.map((device) => device.name).join(', ')}`);
    return chosen.map((device) => ({ deviceId: device.id }));
  }

  async candidates(signal: AbortSignal, taken: ReadonlySet<string>): Promise<readonly SlotBinding[]> {
    const booted = await this.booted(signal);
    // With none booted, one device agent-device boots, as `bind` takes; the caller boots it to learn its id.
    if (booted.length === 0) return taken.size === 0 ? [{}] : [];
    const held = this.held(booted, taken);
    return booted.filter((device) => !held.includes(device)).map((device) => ({ deviceId: device.id }));
  }

  /** The booted devices another session holds: claimed under a session not named after them, or refused (`taken`). */
  private held(booted: readonly ListedDevice[], taken: ReadonlySet<string>): ListedDevice[] {
    return booted.filter((device) => taken.has(device.id) || (device.claimedBy !== undefined && !this.ownSession(device)));
  }

  /** Every booted device of the platform, in agent-device's inventory order. */
  private async booted(signal: AbortSignal): Promise<ListedDevice[]> {
    return (await this.inventory(signal)).filter((device) => device.booted);
  }
}

/**
 * A device another owner took between the inventory and the warm-up: another
 * e2e run's live lock on its session, or a live agent-device session that
 * claimed it. `prepare` moves that slot to the next free device, or drops it
 * when none is free and other slots remain.
 */
class TakenDevice extends Error {
  /** The worker data of a slot that keeps its device when none other is free (`passing`). */
  kept: MobileWorkerData | undefined;

  constructor(
    readonly deviceId: string,
    readonly holder: string,
    readonly refusal: Error,
    /** Refused at the runner start or the open by a short-lived command: the slot may keep its device when none is free. */
    readonly passing: boolean,
  ) {
    super(`device ${deviceId} is held by ${holder}`, { cause: refusal });
  }
}

/** What a worker drives already: its devices' lock keys and its sessions' names, for `acquire` to pass over. */
export interface DrivenDevices {
  readonly devices: ReadonlySet<string>;
  readonly sessions: ReadonlySet<string>;
}

/** One device a worker took for a second handle, with the claim on it. */
export interface AcquiredDevice {
  readonly binding: SlotBinding;
  readonly session: string;
  readonly lock: string;
}

/**
 * What one run's `prepare` holds until its result is disposed: the sessions
 * it warmed, the device locks it claimed, and how to give back what its
 * source acquired.
 */
class PreparedRun implements PreparedRunLedger {
  /** The clients `warm` opened sessions with, by session name, for the dispose to close whatever `warm` got to. */
  readonly warmed = new Map<string, AgentDeviceClient>();
  /** The live-owner locks claimed for the run's workers: token by device lock key. */
  readonly locks = new Map<string, string>();
  /** What the source registered to give back, in order. */
  private readonly finishes: ((info: PoolFinishInfo) => Promise<void>)[] = [];

  constructor(private readonly info: PoolFinishInfo) {}

  onFinish(release: (info: PoolFinishInfo) => Promise<void>): void {
    this.finishes.push(release);
  }

  release(device: string): void {
    const token = this.locks.get(device);
    if (token === undefined) return;
    this.locks.delete(device);
    releaseDevice(device, token);
  }

  /**
   * Gives up a slot's device: closes the session `warm` opened on it, then
   * releases its lock, after the close settles even when `signal` stops the
   * wait first. In that order: once the lock is free another run may resume
   * a session of the same name, which this run's dispose must never close.
   */
  async abandon(device: string, session: string, signal: AbortSignal): Promise<void> {
    const client = this.warmed.get(session);
    this.warmed.delete(session);
    const token = this.locks.get(device);
    const closing = client === undefined ? Promise.resolve() : this.closeWarmed(client);
    try {
      await untilAborted(closing, signal);
    } finally {
      void closing.then(() => {
        if (token !== undefined && this.locks.get(device) === token) this.release(device);
      });
    }
  }

  private async closeWarmed(client: AgentDeviceClient): Promise<void> {
    try {
      await client.sessions.close();
    } catch (cause) {
      if (!isNoSession(cause)) this.info.log(`a warmed session did not close: ${message(cause)}`);
    }
  }

  /**
   * Closes every session `warm` opened and releases what the source
   * acquired, concurrently, so a hung close does not delay a lease release,
   * then lets go of the locks. A session that is gone was closed by its
   * worker first.
   */
  async dispose(signal: AbortSignal, timeoutMs: number | undefined): Promise<void> {
    const sessions = [...this.warmed];
    this.warmed.clear();
    const closed = Promise.all(sessions.map(([, client]) => this.closeWarmed(client)));
    try {
      const finishes = this.finishes.splice(0);
      await Promise.all([untilAborted(closed, signal), ...finishes.map((finish) => finish({ ...this.info, signal, timeoutMs }))]);
    } finally {
      // As `abandon`: a close past the budget keeps its device until it settles.
      void closed.then(() => {
        for (const device of this.locks.keys()) this.release(device);
      });
    }
  }
}

/** Resolves when `promise` settles or `signal` aborts, whichever is first; never rejects. */
export function untilAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const settle = (): void => {
      signal.removeEventListener('abort', settle);
      resolve();
    };
    signal.addEventListener('abort', settle, { once: true });
    promise.then(settle, settle);
  });
}

export class DevicePool {
  private readonly source: DeviceSource;
  /** The platform's device inventory, shared by the configured and the discovered pool. */
  private readonly inventory: DeviceInventory;

  constructor(
    private readonly options: MobileOptions,
    private readonly createClient: ClientFactory,
  ) {
    this.inventory = (signal) => listDevices(this.createClient(this.options.session ?? 'e2e-inventory'), options.platform, signal);
    this.source = this.sourceFor(options.device);
  }

  /** The source the `device` option names: a configured pool, the booted devices, or a provider's leases. */
  private sourceFor(device: MobileOptions['device']): DeviceSource {
    const { platform } = this.options;
    if (device === undefined) return new BootedDevices(platform, this.inventory, (listed) => this.ownsSession(listed));
    if (typeof device === 'string') return new ConfiguredDevices([namedDevice(device)], platform, this.inventory);
    if (isDeviceList(device)) {
      if (device.length === 0) {
        throw new ConfigurationError(
          'INVALID_CONFIG',
          'mobile: `device` is an empty pool; name at least one simulator or emulator, or omit it to use every booted one',
        );
      }
      return new ConfiguredDevices(device.map(namedDevice), platform, this.inventory);
    }
    return new LeasedDevices(asDeviceProvider(device), this.options);
  }

  /**
   * The source this run binds from: the one device `E2E_DEVICE` names when it
   * is set and the pool is local (a provider's leases have no device to
   * name), else the configured one. Read when the run starts, so a
   * `launch()` in a test reads the variable its own run was given.
   */
  private runSource(): DeviceSource {
    const named = process.env[DEVICE_VARIABLE];
    if (named === undefined || named.trim() === '' || this.source instanceof LeasedDevices) return this.source;
    return new ConfiguredDevices([named], this.options.platform, this.inventory);
  }

  /**
   * The device provider when its service records the devices it leases,
   * in every process: the pool is built from the options in the runner and
   * in each worker alike. `undefined` for a local pool, or a provider
   * without `record`.
   */
  get recorder(): RecordingDeviceProvider | undefined {
    return this.source instanceof LeasedDevices ? this.source.recorder : undefined;
  }

  /**
   * The agent-device session a worker's device runs under. A local device's
   * session is named after it, `e2e-<deviceId>`, so the next run on the same
   * device resumes it; a leased one after its lease. With the `session`
   * option the first slot's session is that name and slot `n` is
   * `<session>-<n>`.
   */
  sessionFor(binding: SlotBinding, slot: number): string {
    const { session } = this.options;
    if (session !== undefined) return slot === 0 ? session : `${session}-${slot}`;
    const key = isLocal(binding) ? deviceKey(binding) : (binding.deviceId ?? (binding.leaseId === undefined ? undefined : `lease-${binding.leaseId}`));
    return `e2e-${(key ?? 'device').replaceAll(/[^A-Za-z0-9._-]/g, '_')}`;
  }

  /** Whether a listed device's claim is a session this engine would name for it, and so one it resumes. */
  ownsSession(device: Pick<ListedDevice, 'id' | 'claimedBy'>): boolean {
    const claimed = device.claimedBy;
    if (claimed === undefined) return false;
    const { session } = this.options;
    if (session !== undefined) return claimed === session || claimed.startsWith(`${session}-`);
    return claimed === this.sessionFor({ deviceId: device.id }, 0);
  }

  /**
   * Binds a device to every worker the run will use, at most
   * `info.slots`, claims each session's lock, and warms each, once per run
   * and outside every launch budget, so a worker's `start` finds a booted
   * device. A device another live owner holds is swapped for the next free
   * one, or its slot dropped while others remain. A target nothing runs on
   * binds nothing: a hosted session is billed from the moment it starts. A
   * `prepare` that fails part-way releases what it took before it rethrows.
   */
  async prepare(info: PoolPrepareInfo): Promise<EnginePrepareResult<MobileWorkerData>> {
    const source = this.runSource();
    const slots = Math.min(info.slots, source.size ?? info.slots);
    if (slots <= 0) return {};
    const run = new PreparedRun(info);
    try {
      const workers = await this.placeAll(run, source, { ...info, slots });
      return { workers, dispose: ({ signal, timeoutMs }) => run.dispose(signal, timeoutMs) };
    } catch (cause) {
      await run.dispose(AbortSignal.timeout(FAILED_PREPARE_RELEASE_MS), FAILED_PREPARE_RELEASE_MS).catch(() => undefined);
      throw cause;
    }
  }

  /** Places and warms every slot in order, moving a slot whose device another owner holds. */
  private async placeAll(run: PreparedRun, source: DeviceSource, info: PoolPrepareInfo): Promise<MobileWorkerData[]> {
    const bindings = [...(await source.bind(info, run))];
    // Only a device the pool found by discovery moves on agent-device's refusal; any local pool moves on another run's lock.
    const local = source instanceof BootedDevices || source instanceof ConfiguredDevices ? source : undefined;
    const discovered = source instanceof BootedDevices;
    const taken = new Set<string>();
    const workers: MobileWorkerData[] = [];
    let slot = 0;
    // Each refusal adds a device `candidates` never returns, so a slot runs out of devices rather than looping.
    while (slot < bindings.length) {
      // A configured name resolves to its id only in `place`; both mark the refused device.
      const configured = deviceKey(bindings[slot]!);
      try {
        workers[slot] = await this.place(run, slot, bindings, info, discovered);
        slot++;
      } catch (cause) {
        if (!(cause instanceof TakenDevice) || local === undefined) throw cause;
        taken.add(cause.deviceId);
        if (configured !== undefined) taken.add(configured);
        info.log(`${cause.deviceId} is held by ${cause.holder}; trying the next free device`);
        const driven = new Set(bindings.filter((_, other) => other !== slot).map((binding) => deviceKey(binding) ?? ''));
        const next = (await local.candidates(info.signal, taken)).find((binding) => !driven.has(deviceKey(binding) ?? ''));
        if (next !== undefined) {
          // A short-lived refusal kept its claim in case the slot stayed; it moves, so the refused device is free again.
          if (cause.kept !== undefined) await run.abandon(deviceLockKey(cause.kept.binding, cause.kept.session), cause.kept.session, info.signal);
          info.log(`slot ${slot} drives ${deviceLabel(next)} instead`);
          bindings[slot] = next;
        } else if (cause.passing && cause.kept !== undefined) {
          info.log(`slot ${slot} keeps ${cause.deviceId}: no other device is free, and the claim ends with its command, so the worker's start tries it again`);
          workers[slot] = cause.kept;
          slot++;
        } else if (bindings.length > 1) {
          bindings.splice(slot, 1);
          info.log(`no other device is free for slot ${slot}; the run goes on with ${bindings.length} worker(s)`);
        } else {
          throw new EngineError(
            'ENGINE_FAILURE',
            `${cause.refusal.message.replace(/\.$/, '')}; no other ${this.options.platform} device in the pool is free for worker slot ${slot}: boot another one, or name a free device`,
            { retryable: false, cause: cause.refusal },
          );
        }
      }
    }
    return workers;
  }

  /**
   * One slot: its device identified, its session named after it and that
   * session's lock claimed, then the device warmed. A lock another live
   * owner holds, or a refusal by another agent-device session of a device
   * the pool discovered, is a `TakenDevice`.
   */
  private async place(run: PreparedRun, slot: number, bindings: SlotBinding[], info: PoolPrepareInfo, discovered: boolean): Promise<MobileWorkerData> {
    let binding = bindings[slot]!;
    if (isLocal(binding) && binding.deviceId === undefined) {
      binding = await this.identify(binding, info.signal, info.log);
      bindings[slot] = binding;
    }
    const session = this.sessionFor(binding, slot);
    const device = deviceLockKey(binding, session);
    let lock: string | undefined;
    if (isLocal(binding)) {
      lock = lockToken();
      if (!claimDevice(device, lock)) {
        const owner = deviceOwner(device, lock);
        const holder = owner === undefined ? 'another e2e run' : `another e2e run (pid ${owner.pid}, lock ${owner.lockFile})`;
        throw new TakenDevice(device, holder, new EngineError('ENGINE_FAILURE', `device ${deviceLabel(binding) ?? session} is in use by ${holder}`, { retryable: false }), false);
      }
      run.locks.set(device, lock);
    }
    const worker: MobileWorkerData = obj({ binding: obj({ ...binding, session }), session, lock, runId: info.runId, targetName: info.targetName });
    try {
      await this.warm(run, slot, bindings.length, binding, session, info, discovered);
    } catch (cause) {
      if (cause instanceof TakenDevice && cause.passing) cause.kept = worker;
      else await run.abandon(device, session, info.signal);
      throw cause;
    }
    return worker;
  }

  /**
   * The device a local binding without an id drives, by id: the one booted
   * device of that name when the inventory lists exactly one, else the one
   * agent-device boots for the selection (a shut-down simulator, an AVD by
   * name, or the newest when nothing is named) under a session of its own,
   * closed right after, so the device's own session can be named after it.
   */
  private async identify(binding: SlotBinding, signal: AbortSignal, log: (line: string) => void): Promise<SlotBinding> {
    if (binding.device !== undefined && readsAsDeviceId(binding.device)) return byId(binding, binding.device);
    if (binding.device !== undefined) {
      const name = binding.device.toLowerCase();
      const booted = (await this.inventory(signal)).filter((device) => device.booted && device.name.toLowerCase() === name);
      if (booted.length === 1) return byId(binding, booted[0]!.id);
    }
    const client = this.createClient(`e2e-boot-${randomUUID().slice(0, 8)}`, binding);
    const label = deviceLabel(binding) ?? `a ${this.options.platform} device`;
    log(`booting ${label} to learn its id`);
    try {
      const booted = await runCommand('boot', () => client.devices.boot(bootRequest(deviceSelection(this.options.platform, binding))), signal);
      // A daemon that names no id leaves the device as configured, and its session named after that.
      return typeof booted.id === 'string' && booted.id !== '' ? byId(binding, booted.id) : binding;
    } finally {
      await client.sessions.close().catch(() => undefined);
    }
  }

  /**
   * Another free local device for a worker's second handle: the first the
   * pool may drive that the worker does not drive already (`driven`, by
   * device and by session), no other live owner holds, and whose lock this
   * claim takes. `undefined` for a leased pool, or when none is free. A
   * worker started without `prepare` acquires its own device under the
   * first slot's session (`primary`); any other acquisition is an extra
   * handle's (`acquiredSessionFor`). Only the first follows `E2E_DEVICE`:
   * the device it names is the run's, which the worker drives already, so
   * an extra handle takes from the configured pool.
   */
  async acquire(driven: DrivenDevices, signal: AbortSignal, log: (line: string) => void, primary = false): Promise<AcquiredDevice | undefined> {
    const source = primary ? this.runSource() : this.source;
    if (!(source instanceof BootedDevices || source instanceof ConfiguredDevices)) return undefined;
    for (const candidate of await source.candidates(signal, driven.devices)) {
      const binding = candidate.deviceId === undefined ? await this.identify(candidate, signal, log) : candidate;
      // A device booted to learn its id may be one the worker drives already.
      if (driven.devices.has(deviceKey(binding) ?? '')) continue;
      const lock = lockToken();
      const session = primary ? this.sessionFor(binding, 0) : this.acquiredSessionFor(binding, lock);
      if (driven.sessions.has(session)) continue;
      if (claimDevice(deviceLockKey(binding, session), lock)) return { binding: obj({ ...binding, session }), session, lock };
    }
    return undefined;
  }

  /**
   * The session an acquired device runs under. Named after the device, as
   * `sessionFor` names it, unless the `session` option names every session:
   * then `<session>-<claim>`, from the claim's own token, since the
   * `<session>-<n>` names belong to the run's worker slots, and another
   * worker's daemon session must never be resumed by this one.
   */
  private acquiredSessionFor(binding: SlotBinding, lock: string): string {
    const { session } = this.options;
    return session === undefined ? this.sessionFor(binding, 0) : `${session}-${lock.replaceAll('-', '').slice(0, 12)}`;
  }

  /**
   * Boots a slot's device, starts the iOS automation runner on it, and
   * opens the pinned app on it once, so a test that starts without
   * `app.open()` finds it on screen. A plain foreground open, with none of the
   * engine's launch options: an app still running from an earlier run keeps
   * its process either way, and a test's `app.open()` relaunches it with them.
   * `prepare` warms one slot after another, on purpose: workers booting at
   * once contend for the host and the daemon, and one cold boot pushes the
   * others past `launchTimeout`. Each slot warms under the session its worker
   * resumes. A device that cannot boot ends the run here; an app that does
   * not open is logged and left to the first attempt, unless another session
   * refused a device the pool found, which `prepare` then swaps for the next
   * free one. With none free, it keeps the device when the refusal was a
   * short-lived command's, else drops the slot while other slots remain.
   * An automation runner that is busy or wedged from an earlier run ends it
   * here too: the first attempt could only meet the same runner and fail its
   * first observation with the app blamed, and the message names the
   * recovery. A runner that did not start leaves the slot unopened: the open
   * would start it again under a shorter budget. A build the suite installs
   * with `device.installApp()` is not on the device yet, so that slot boots
   * and starts the runner only, unless a lease says the build is already
   * there. Each slot logs one line of how long its boot, runner start, and
   * open took, a failed step included.
   */
  private async warm(run: PreparedRun, slot: number, slots: number, binding: SlotBinding, session: string, info: PoolPrepareInfo, discovered: boolean): Promise<void> {
    // A refusal moves only a device the pool found by its id; any other is left to the first attempt.
    const movable = discovered && binding.deviceId !== undefined;
    const label = deviceLabel(binding) ?? `a booted ${this.options.platform} device`;
    const where = deviceSelection(this.options.platform, binding);
    const at = `session ${session} on ${label}`;
    const client = this.createClient(session, binding);
    // Held before its first command: a boot that fails still opened the session.
    run.warmed.set(session, client);
    info.log(`booting ${label} (${slot + 1} of ${slots})`);
    const took: string[] = [];
    let booted = false;
    try {
      await timed(took, 'boot', () => runCommand('boot', () => client.devices.boot(bootRequest(where)), info.signal, at));
      booted = true;
      const runnerUp = this.options.platform !== 'ios' || (await timed(took, 'iOS runner', () => prepareRunner(client, where, info, at, movable)));
      const app = pinnedApp(info.app, binding.installedApp);
      if (app === undefined || !runnerUp) return;
      // A build the suite installs itself is not on the device yet, so there
      // is nothing to open: the first attempt installs it.
      if (info.app.appPath !== undefined && binding.installedApp === undefined) {
        info.log(`${label}: ${app} awaits the suite's device.installApp()`);
        return;
      }
      try {
        await timed(took, `open ${app}`, () => runCommand(`open ${app}`, () => client.apps.open({ app, ...where }), info.signal, at));
      } catch (cause) {
        if (info.signal.aborted || isRunnerFailure(cause) || (movable && deviceHolder(cause) !== undefined)) throw cause;
        info.log(`${label}: ${app} did not open (${message(cause)}); the first attempt opens it`);
      }
    } catch (cause) {
      const holder = movable ? deviceHolder(cause) : undefined;
      if (holder === undefined || binding.deviceId === undefined || !(cause instanceof Error)) throw cause;
      // A short-lived command's claim after the boot ends with that command, so the worker's start may try the device again.
      throw new TakenDevice(binding.deviceId, `agent-device session "${holder}"`, cause, booted && isShortLivedClaim(cause));
    } finally {
      info.log(`${label}: ${took.join(', ')}`);
    }
  }
}

/** The fields of a run's `prepare` the warm-up reads. */
type WarmInfo = Pick<PoolPrepareInfo, 'signal' | 'log'> & { readonly app: MobileApp };

/**
 * Runs one warm-up step and appends `<name> <seconds>s` to `took`, also when
 * the step throws, so the line `warm` logs for the slot says where a slow or
 * failed prepare spent its time.
 */
async function timed<T>(took: string[], name: string, step: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await step();
  } finally {
    took.push(`${name} ${((performance.now() - start) / 1000).toFixed(1)}s`);
  }
}

/**
 * Starts the slot's iOS automation runner under `prepare ios-runner`, whose
 * startup budget covers a cold simulator. Left to the first `open`, the
 * start runs inside that request's 90 s envelope, which a cold runner on a
 * loaded CI Mac outlasts. A runner that is busy or wedged ends the run
 * here, like a warm-up open that meets one; any other failure is logged and
 * left to the first attempt. True when the runner is up.
 */
async function prepareRunner(client: AgentDeviceClient, where: DeviceSelection, info: WarmInfo, at: string, movable: boolean): Promise<boolean> {
  try {
    await runCommand('prepare ios-runner', () => client.command.prepare({ action: 'ios-runner', ...where }), info.signal, at);
    return true;
  } catch (cause) {
    if (info.signal.aborted || isRunnerFailure(cause) || (movable && deviceHolder(cause) !== undefined)) throw cause;
    info.log(`${at}: automation runner not prepared (${message(cause)}); the first attempt starts it`);
    return false;
  }
}
