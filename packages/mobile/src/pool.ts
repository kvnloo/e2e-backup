/**
 * The devices one target drives: one simulator or emulator per worker, each
 * under an agent-device session named after the run and the worker slot
 * (`e2e-<runId>-<slot>`). A named `device` is a pool of one and a list a pool
 * of many; with no `device` the pool is every booted device of the platform
 * no other session holds, discovered in `prepare`; `E2E_DEVICE` (`e2e run
 * --device`) narrows a local pool to one device; a `DeviceProvider` leases
 * one hosted device per worker instead. Each is a `DeviceSource`.
 *
 * Every run and every `launch()` has a run id of its own, so its sessions are
 * its own too: a device another run, a nested `launch()`, or a sibling
 * handle drives is claimed by a session of another name, which agent-device
 * lists (`claimedBy`) and refuses to hand over. `prepare` binds one device
 * per worker, skips or moves off a device another session holds, warms each
 * once per run before any worker exists, and hands each worker its
 * `MobileWorkerData`. What `prepare` returns closes the sessions it warmed
 * and releases what the source acquired. A worker that opens a second handle
 * takes another free device with `acquire`.
 *
 * With `externallyManaged`, the target's one slot drives the session the
 * `session` option names, which something outside the run opened: `prepare`
 * checks it is open and binds the device it lists, but never boots that
 * device, starts its runner, or closes the session; a provider's lease is
 * still taken and released.
 */

import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import type { AgentDeviceSession, DeviceBootOptions } from 'agent-device';
import { ConfigurationError, EngineError, obj, type EnginePrepareResult } from '@e2e-dev/core/engine';
import {
  deviceKey,
  deviceLabel,
  deviceSelection,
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

/**
 * The session `mobile()`'s `externallyManaged` attaches to: `session`,
 * exactly as given. `undefined` when the engine opens sessions of its own.
 * `INVALID_CONFIG` for a value that is not a boolean, an attach with no
 * session named, or a device list: one session drives one device.
 */
function attachedSession(options: Pick<MobileOptions, 'externallyManaged' | 'session' | 'device'>): string | undefined {
  const { externallyManaged, session, device } = options;
  if (externallyManaged !== undefined && typeof externallyManaged !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: \`externallyManaged\` must be true or false, got ${JSON.stringify(externallyManaged)}`);
  }
  if (externallyManaged !== true) return undefined;
  if (typeof session !== 'string' || session.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `externallyManaged` attaches to the agent-device session `session` names, and `session` is missing or blank; name the open session');
  }
  if (isDeviceList(device)) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: an externally managed session drives one device, so `device` names that device or a provider, not a list');
  }
  return session;
}

/** The device agent-device lists a session on. */
interface SessionDevice {
  readonly id: string;
  readonly name: string;
}

/**
 * The device the externally managed `session` drives, from agent-device's
 * session list (`client.sessions.list()`) on the binding's daemon, by the
 * exact address a client names it by. `ENGINE_FAILURE` when no such session
 * is open, or when it drives a device of another platform, or another
 * device than the one configured: the engine never opens a session in its
 * place. A device a provider's lease reports is not compared: it may name
 * the device another way than agent-device does.
 */
export function attachedDevice(listed: unknown, session: string, platform: MobilePlatform, binding: Pick<SlotBinding, 'device' | 'deviceId' | 'leaseId'>): SessionDevice {
  const sessions = (Array.isArray(listed) ? listed : []).filter((entry): entry is Partial<AgentDeviceSession> => typeof entry === 'object' && entry !== null);
  const addressOf = (entry: Partial<AgentDeviceSession>): unknown => entry.address ?? entry.name;
  const found = sessions.find((entry) => addressOf(entry) === session);
  if (found === undefined) {
    const open = sessions.map(addressOf).filter((address): address is string => typeof address === 'string');
    const listing = open.length === 0 ? 'none is open' : `open: ${open.map((address) => JSON.stringify(address)).join(', ')}`;
    throw new EngineError('ENGINE_FAILURE', `no agent-device session "${session}" is open to attach to (${listing}); open it before the run, or drop \`externallyManaged\` so the engine opens its own`, { retryable: false });
  }
  const { platform: on, id, name } = found.device ?? {};
  if (on !== platform) {
    throw new EngineError('ENGINE_FAILURE', `agent-device session "${session}" is on ${typeof on === 'string' ? on : 'no known platform'}, not ${platform}`, { retryable: false });
  }
  if (typeof id !== 'string' || id === '') {
    throw new EngineError('ENGINE_FAILURE', `agent-device session "${session}" lists no device id to attach to`, { retryable: false });
  }
  const shown = typeof name === 'string' && name !== '' ? name : id;
  const configured = binding.leaseId === undefined ? deviceKey(binding) : undefined;
  if (configured !== undefined && ![id, shown].some((known) => sameDeviceName(configured, known))) {
    throw new EngineError('ENGINE_FAILURE', `agent-device session "${session}" drives ${shown} (${id}), not the configured device ${deviceKey(binding)}`, { retryable: false });
  }
  return { id, name: shown };
}

/**
 * Which daemon a binding's client reaches, as `mobile()`'s client factory
 * routes it: the lease's daemon URL, or the environment's when the binding
 * names neither a daemon nor a state directory, without a trailing slash;
 * else, the URL being empty, the local daemon of the client's state
 * directory, or of the environment's.
 */
function daemonIdentity(binding: Pick<SlotBinding, 'daemon' | 'client'>): string {
  const stateDir = binding.client?.stateDir;
  // The factory sends a provider's local daemon an empty URL, and an empty URL is local in agent-device either way.
  const url = binding.daemon !== undefined ? binding.daemon.baseUrl : typeof stateDir === 'string' ? '' : process.env['AGENT_DEVICE_DAEMON_BASE_URL']?.trim();
  // agent-device takes a blank state directory as its default one.
  if (typeof stateDir === 'string' && (url === undefined || url === '')) return `state:${stateDirectory(stateDir.trim() === '' ? defaultStateDirectory() : stateDir)}`;
  if (url !== undefined && url !== '') {
    try {
      const parsed = new URL(url);
      return `url:${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
    } catch {
      return `url:${url}`;
    }
  }
  const ambient = process.env['AGENT_DEVICE_STATE_DIR']?.trim();
  return `state:${stateDirectory(ambient === undefined || ambient === '' ? defaultStateDirectory() : ambient)}`;
}

/** agent-device's own default state directory: `.agent-device` under the home directory. */
function defaultStateDirectory(): string {
  return path.join(process.env['HOME'] || homedir(), '.agent-device');
}

/**
 * A state directory as one path, `~` expanded, links resolved, and no
 * trailing separator, so two spellings of one directory (`/tmp` and
 * `/private/tmp` on macOS) name one daemon. A directory not made yet is
 * named through its nearest existing parent.
 */
function stateDirectory(dir: string): string {
  const trimmed = dir.trim();
  const expanded = trimmed === '~' || trimmed.startsWith('~/') ? path.join(process.env['HOME'] || homedir(), trimmed.slice(1)) : trimmed;
  const missing: string[] = [];
  let existing = path.resolve(expanded);
  for (;;) {
    try {
      return path.join(realpathSync.native(existing), ...missing);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(expanded);
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/** Whether two device names or ids are one, as agent-device matches them: case aside, `_` read as a space, runs of spaces as one. */
function sameDeviceName(a: string, b: string): boolean {
  const fold = (name: string): string => name.toLowerCase().replaceAll('_', ' ').replaceAll(/\s+/g, ' ').trim();
  return fold(a) === fold(b);
}

/** Where every copy of this package in the process finds the attachment registry. */
const ATTACHMENTS: unique symbol = Symbol.for('@e2e-dev/mobile/attachments');

/**
 * The externally managed sessions this process drives, by daemon and
 * session, and the run's target that holds each. Kept on `globalThis`, so
 * every copy of this package loaded in the process shares it.
 */
const attachments: Map<string, { readonly holder: string; holds: number }> = (() => {
  const realm = globalThis as { [ATTACHMENTS]?: Map<string, { readonly holder: string; holds: number }> };
  realm[ATTACHMENTS] ??= new Map();
  return realm[ATTACHMENTS];
})();

/**
 * Claims the externally managed `session` on `binding`'s daemon for one
 * run's target (`holder`), so two targets, or a nested `launch()`, never
 * drive it at once from this process; returns the release, which is safe to
 * call twice. `UNSUPPORTED_CAPABILITY` while another holder has it.
 */
export function claimAttachment(session: string, binding: Pick<SlotBinding, 'daemon' | 'client'>, holder: string): () => void {
  const key = `${daemonIdentity(binding)}\n${session}`;
  const held = attachments.get(key);
  if (held !== undefined && held.holder !== holder) {
    throw new EngineError('UNSUPPORTED_CAPABILITY', `agent-device session "${session}" is externally managed and already driven by another target or launch in this process; it takes one at a time`, { retryable: false });
  }
  const claim = held ?? { holder, holds: 0 };
  claim.holds++;
  attachments.set(key, claim);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    claim.holds--;
    if (claim.holds === 0 && attachments.get(key) === claim) attachments.delete(key);
  };
}

/**
 * The one device an externally managed session drives: the device `device`
 * names, checked against the session when it is attached, else whichever
 * the session is on.
 */
class AttachedSession implements DeviceSource {
  readonly size = 1;
  readonly binding: SlotBinding;

  constructor(device: string | undefined) {
    this.binding = device === undefined ? {} : { device };
  }

  async bind(): Promise<readonly SlotBinding[]> {
    return [this.binding];
  }
}

/** Whether a source is a local pool, which has other devices to move a slot to. */
function isLocalSource(source: DeviceSource): source is ConfiguredDevices | BootedDevices {
  return source instanceof ConfiguredDevices || source instanceof BootedDevices;
}

/** Whether a binding selects, by id, a device another session holds. */
function isHeld(binding: SlotBinding, held: ReadonlySet<string>): boolean {
  return binding.deviceId !== undefined && held.has(binding.deviceId);
}

/** Whether a binding drives a device on this machine's own daemon, rather than a provider's lease. */
function isLocal(binding: SlotBinding): boolean {
  return binding.daemon === undefined && binding.client === undefined && binding.leaseId === undefined;
}

/** A local source that can list every device it may drive, for a moved slot and `acquire`. */
interface LocalSource extends DeviceSource {
  /** Every device the source may drive, in preference order, but those `taken` names. */
  candidates(signal: AbortSignal, taken: ReadonlySet<string>): Promise<readonly SlotBinding[]>;
}

/** Names the session slot `slot` of run `runId` drives on target `targetName`; see `DevicePool.sessionFor`. */
type SessionNamer = (runId: string, slot: number, targetName: string) => string;

/** How `DevicePool.acquire` picks: for the worker's own device (`primary`), and through `reserve` beside other acquires. */
interface AcquireOptions {
  readonly primary?: boolean;
  readonly reserve?: (device: string) => boolean;
}

/**
 * The devices named in the config, bound in order, as many as the run has
 * slots, each a name or the id `bindConfiguredDevices` resolves it to. A
 * failed listing fails `prepare`, as discovery does. A device another session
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
 * simulator or emulator agent-device picks. A device held by one of the
 * run's own slot sessions stays in the pool: that is the session it resumes.
 */
class BootedDevices implements LocalSource {
  constructor(
    private readonly platform: MobilePlatform,
    private readonly inventory: DeviceInventory,
    private readonly session: SessionNamer,
  ) {}

  async bind(info: PoolPrepareInfo): Promise<readonly SlotBinding[]> {
    const booted = await this.booted(info.signal);
    const own = new Set(Array.from({ length: info.slots }, (_, slot) => this.session(info.runId, slot, info.targetName)));
    const held = booted.filter((device) => device.claimedBy !== undefined && !own.has(device.claimedBy));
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
    return booted.filter((device) => !taken.has(device.id)).map((device) => ({ deviceId: device.id }));
  }

  /** Every booted device of the platform, in agent-device's inventory order. */
  private async booted(signal: AbortSignal): Promise<ListedDevice[]> {
    return (await this.inventory(signal)).filter((device) => device.booted);
  }
}

/**
 * A device another live agent-device session claimed between the inventory
 * and the warm-up: another run's, a nested `launch()`'s, or a sibling
 * handle's. `prepare` moves that slot to the next free device, or drops it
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

/**
 * What one run's `prepare` holds until its result is disposed: the sessions
 * it warmed, and how to give back what its source acquired.
 */
class PreparedRun implements PreparedRunLedger {
  /** The clients `warm` opened sessions with, by session name, for the dispose to close whatever `warm` got to. */
  readonly warmed = new Map<string, AgentDeviceClient>();
  /** What the source registered to give back, in order. */
  private readonly finishes: ((info: PoolFinishInfo) => Promise<void>)[] = [];
  /** What the run holds until the rest is given back: an externally managed session's claim. */
  private readonly held: (() => void)[] = [];
  /** The closes of abandoned slots still running, which the dispose waits for too. */
  private readonly abandoning = new Set<Promise<void>>();

  constructor(private readonly info: PoolFinishInfo) {}

  onFinish(release: (info: PoolFinishInfo) => Promise<void>): void {
    this.finishes.push(release);
  }

  /** Runs `release` once everything else the dispose gives back is given back, a provider's lease included. */
  holdUntilDisposed(release: () => void): void {
    this.held.push(release);
  }

  /** Gives up a slot's device: closes the session `warm` opened on it, so its device is free for another session. */
  async abandon(session: string, signal: AbortSignal): Promise<void> {
    const client = this.warmed.get(session);
    this.warmed.delete(session);
    if (client === undefined) return;
    const closing = this.track(this.closeWarmed(client));
    await untilAborted(closing, signal);
  }

  /**
   * Closes `client`'s session again once a boot the run stopped waiting for
   * settles: agent-device opens the session when the boot lands, after any
   * close before it, which would leave the device claimed under a live pid.
   */
  closeAfter(boot: Promise<unknown>, client: AgentDeviceClient): void {
    const close = (): Promise<void> => this.closeWarmed(client);
    this.track(boot.then(close, close));
  }

  private track(closing: Promise<void>): Promise<void> {
    this.abandoning.add(closing);
    void closing.then(() => this.abandoning.delete(closing));
    return closing;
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
   * acquired, concurrently, so a hung close does not delay a lease release.
   * A session that is gone was closed by its worker first.
   */
  async dispose(signal: AbortSignal, timeoutMs: number | undefined): Promise<void> {
    const sessions = [...this.warmed];
    this.warmed.clear();
    const closed = Promise.all([...sessions.map(([, client]) => this.closeWarmed(client)), ...this.abandoning]);
    const finishes = this.finishes.splice(0);
    try {
      await Promise.all([untilAborted(closed, signal), ...finishes.map((finish) => finish({ ...this.info, signal, timeoutMs }))]);
    } finally {
      for (const release of this.held.splice(0)) release();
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
  /** The session `externallyManaged` attaches to, which the engine never boots, prepares, or closes; `undefined` when it opens its own. */
  readonly attached: string | undefined;
  private readonly source: DeviceSource;
  /** The platform's device inventory, shared by the configured and the discovered pool. */
  private readonly inventory: DeviceInventory;

  constructor(
    private readonly options: MobileOptions,
    private readonly createClient: ClientFactory,
  ) {
    this.inventory = async (signal) => {
      const devices = await listDevices(this.createClient(this.options.session ?? 'e2e-inventory'), options.platform, signal);
      return this.reclaimDeadSessions(devices);
    };
    this.attached = attachedSession(options);
    this.source = this.sourceFor(options.device);
  }

  /** The source the `device` option names: a configured pool, the booted devices, or a provider's leases. */
  private sourceFor(device: MobileOptions['device']): DeviceSource {
    const { platform } = this.options;
    if (this.attached !== undefined && (device === undefined || typeof device === 'string')) {
      return new AttachedSession(device === undefined ? undefined : namedDevice(device));
    }
    if (device === undefined) return new BootedDevices(platform, this.inventory, (runId, slot, targetName) => this.sessionFor(runId, slot, targetName));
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
    // An attached session's device is the session's: the one named is checked against it.
    if (this.source instanceof AttachedSession) return new AttachedSession(named);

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
   * The agent-device session worker slot `slot` of run `runId` drives on
   * target `targetName`: `<prefix>-h<host>-p<pid>-<runId>-t<target hash>-<slot>`,
   * where `<prefix>` is `session` or `e2e`. Every run and nested `launch()`
   * has a run id of its own (even with the `session` option set), two mobile
   * targets of one run differ by the hash of their names, and the owner
   * machine and pid let a later run on that machine close sessions a killed
   * process left behind. An externally managed session is `session` as
   * given, for its one slot.
   */
  sessionFor(runId: string, slot: number, targetName: string): string {
    if (this.attached !== undefined) {
      if (slot !== 0) throw new EngineError('INVALID_STATE', `an externally managed session drives one worker, not slot ${slot}`, { retryable: false });
      return this.attached;
    }
    return `${this.prefix}-${OWNER}${ownedTail(runId, slot, targetName)}`;
  }

  /**
   * The session a context opened beside worker session `session` drives:
   * the worker's name with a `-ctx-<id>` suffix, owned by this process, so a
   * worker that dies while the run's process lives (`--watch`, `e2e mcp`)
   * leaves a session the next run reclaims.
   */
  contextSessionFor(session: string): string {
    if (this.attached !== undefined) {
      throw new EngineError('UNSUPPORTED_CAPABILITY', `another context needs another ${this.options.platform} device, and an externally managed session drives one`, { retryable: false });
    }
    const owned = ownedSession(session, this.prefix);
    const context = `-ctx-${randomUUID().slice(0, 8)}`;
    return owned === undefined ? `${session}${context}` : `${this.prefix}-${OWNER}${owned.tail}${context}`;
  }

  private get prefix(): string {
    return this.options.session ?? 'e2e';
  }

  /**
   * Closes orphaned sessions `sessionFor` named for a process of this
   * machine that is gone, so their devices return to the pool. Only on the
   * daemon of this machine, and only a session this machine's host tag
   * names: a runner elsewhere that shares this daemon, or a leased or remote
   * daemon, names a process `process.kill` here cannot see.
   */
  private async reclaimDeadSessions(devices: ListedDevice[]): Promise<ListedDevice[]> {
    if (!isLocalSource(this.source) || !ambientDaemonIsLocal()) return devices;
    const stale = new Set<string>();
    for (const device of devices) {
      if (device.claimedBy !== undefined && isDeadOwnedSession(device.claimedBy, this.prefix)) stale.add(device.claimedBy);
    }
    if (stale.size === 0) return devices;
    const freed = new Set<string>();
    await Promise.all(
      [...stale].map(async (session) => {
        try {
          await this.createClient(session).sessions.close();
          freed.add(session);
        } catch {
          // Leave as claimed if closing failed.
        }
      }),
    );
    if (freed.size === 0) return devices;
    return devices.map((device) => (device.claimedBy !== undefined && freed.has(device.claimedBy) ? { id: device.id, name: device.name, booted: device.booted } : device));
  }

  /**
   * Binds a device to every worker the run will use, at most `info.slots`,
   * and warms each, once per run and outside every launch budget, so a
   * worker's `start` finds a booted device. A device another live session
   * holds is swapped for the next free one, or its slot dropped while others
   * remain. A target nothing runs on
   * binds nothing: a hosted session is billed from the moment it starts. A
   * `prepare` that fails part-way releases what it took before it rethrows.
   */
  async prepare(info: PoolPrepareInfo): Promise<EnginePrepareResult<MobileWorkerData>> {
    const source = this.runSource();
    // An attached session is one device's, whatever the source: a provider leases one device for it.
    const slots = Math.min(info.slots, source.size ?? info.slots, this.attached === undefined ? info.slots : 1);
    if (slots <= 0) return {};
    if (this.attached !== undefined && info.slots > 1) info.log(`session ${this.attached} is externally managed, so the target runs 1 worker of ${info.slots}`);
    const run = new PreparedRun(info);
    try {
      const workers = await this.placeAll(run, source, { ...info, slots });
      return { workers, dispose: ({ signal, timeoutMs }) => run.dispose(signal, timeoutMs) };
    } catch (cause) {
      await run.dispose(AbortSignal.timeout(FAILED_PREPARE_RELEASE_MS), FAILED_PREPARE_RELEASE_MS).catch(() => undefined);
      throw cause;
    }
  }

  /** Places and warms every slot in order, moving a slot whose device another session holds. */
  private async placeAll(run: PreparedRun, source: DeviceSource, info: PoolPrepareInfo): Promise<MobileWorkerData[]> {
    const bindings = [...(await source.bind(info, run))];
    // Only a local pool has another device to move to; a provider's lease is the provider's to place.
    const local = isLocalSource(source) ? source : undefined;
    const own = new Set(bindings.map((_, slot) => this.sessionFor(info.runId, slot, info.targetName)));
    const taken = new Set<string>();
    const workers: MobileWorkerData[] = [];
    let slot = 0;
    // Each refusal adds a device `candidates` never returns, so a slot runs out of devices rather than looping.
    while (slot < bindings.length) {
      // A configured name resolves to its id only in `place`; both mark the refused device.
      const configured = deviceKey(bindings[slot]!);
      try {
        workers[slot] = await this.place(run, slot, bindings, info, local !== undefined);
        slot++;
      } catch (cause) {
        if (!(cause instanceof TakenDevice) || local === undefined) throw cause;
        taken.add(cause.deviceId);
        if (configured !== undefined) taken.add(configured);
        info.log(`${cause.deviceId} is held by ${cause.holder}; trying the next free device`);
        const driven = new Set(bindings.filter((_, other) => other !== slot).map((binding) => deviceKey(binding) ?? ''));
        const held = await this.heldDevices(info.signal, own);
        const next = (await local.candidates(info.signal, taken)).find((binding) => !driven.has(deviceKey(binding) ?? '') && !isHeld(binding, held));
        if (next !== undefined) {
          // A short-lived refusal kept the slot's session in case the slot stayed; it moves, so that session goes.
          if (cause.kept !== undefined) await run.abandon(cause.kept.session, info.signal);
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
    const reservedDevices = workers.map((worker) => deviceKey(worker.binding)).filter((id): id is string => id !== undefined);
    if (reservedDevices.length === 0) return workers;
    return workers.map((worker) => ({ ...worker, reservedDevices }));
  }

  /**
   * One slot: its device identified, its session named after the run and
   * the slot, then the device warmed. A local device another agent-device
   * session refuses is a `TakenDevice`.
   */
  private async place(run: PreparedRun, slot: number, bindings: SlotBinding[], info: PoolPrepareInfo, local: boolean): Promise<MobileWorkerData> {
    let binding = bindings[slot]!;
    const session = this.sessionFor(info.runId, slot, info.targetName);
    if (this.attached !== undefined) {
      // Neither warmed nor closed: the session's owner booted its device, and the first attempt opens the app.
      run.holdUntilDisposed(claimAttachment(session, binding, `${info.runId}\n${info.targetName}`));
      binding = await this.attach(binding, session, info.signal);
      bindings[slot] = binding;
      info.log(`attached to session ${session} on ${deviceLabel(binding) ?? 'its device'}`);
      return { binding: obj({ ...binding, session }), session, runId: info.runId, targetName: info.targetName };
    }
    if (isLocal(binding) && binding.deviceId === undefined) {
      binding = await this.identify(binding, info.signal, info.log);
      bindings[slot] = binding;
    }
    const worker: MobileWorkerData = { binding: obj({ ...binding, session }), session, runId: info.runId, targetName: info.targetName };
    try {
      await this.warm(run, slot, bindings.length, binding, session, info, local);
    } catch (cause) {
      if (cause instanceof TakenDevice && cause.passing) cause.kept = worker;
      else await run.abandon(session, info.signal);
      throw cause;
    }
    return worker;
  }

  /**
   * `binding` bound to the device the externally managed `session` drives,
   * by its id; see `attachedDevice`. A provider's lease keeps the device it
   * reported, which its `record` is handed back.
   */
  private async attach(binding: SlotBinding, session: string, signal: AbortSignal): Promise<SlotBinding> {
    const listed = await runCommand('session list', () => this.createClient(session, binding).sessions.list(), signal, `session ${session}`);
    const device = attachedDevice(listed, session, this.options.platform, binding);
    return binding.leaseId === undefined ? { ...binding, deviceId: device.id } : binding;
  }

  /**
   * The ids of the devices a session outside `own` holds, by agent-device's
   * inventory: such a device would only refuse the session that tries it.
   */
  private async heldDevices(signal: AbortSignal, own: ReadonlySet<string>): Promise<ReadonlySet<string>> {
    return new Set((await this.inventory(signal)).filter((device) => device.claimedBy !== undefined && !own.has(device.claimedBy)).map((device) => device.id));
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
    // Owned by this process, so a run after one killed mid-boot reclaims the device it claimed.
    const client = this.createClient(`${this.prefix}-${OWNER}-boot-${randomUUID().slice(0, 8)}`, binding);
    const label = deviceLabel(binding) ?? `a ${this.options.platform} device`;
    log(`booting ${label} to learn its id`);
    let boot: Promise<{ readonly id?: unknown }> | undefined;
    const close = async (): Promise<void> => {
      await client.sessions.close().catch(() => undefined);
    };
    try {
      const booted = await runCommand('boot', () => (boot = client.devices.boot(bootRequest(deviceSelection(this.options.platform, binding)))), signal);
      // A daemon that names no id leaves the device as configured.
      return typeof booted.id === 'string' && booted.id !== '' ? byId(binding, booted.id) : binding;
    } finally {
      await close();
      // A boot cancelled before it landed opens its session when it does; that session is closed then.
      if (signal.aborted && boot !== undefined) void boot.then(close, close);
    }
  }

  /**
   * Another free local device to drive under `session`: the first the pool
   * may drive that is not in `skip` (the devices the worker drives already,
   * and those that refused it) and no other session holds. `undefined` for a
   * leased pool, or when none is free. A worker started without `prepare`
   * acquires its own device (`primary`), and only it follows `E2E_DEVICE`:
   * the device it names is the run's, which the worker drives already, so a
   * handle opened beside it takes from the configured pool. `reserve`
   * claims a device for the caller, by its configured name before a boot
   * resolves it and by its id after, and refuses one an acquire beside it
   * holds: two at once never boot the same device. What it reserved is the
   * caller's to release.
   */
  async acquire(session: string, skip: ReadonlySet<string>, signal: AbortSignal, log: (line: string) => void, { primary = false, reserve }: AcquireOptions = {}): Promise<SlotBinding | undefined> {
    const source = primary ? this.runSource() : this.source;
    // An attached session is the worker's own device; its start checks that the session is open.
    if (source instanceof AttachedSession) return primary ? obj({ ...source.binding, session }) : undefined;
    if (!isLocalSource(source)) return undefined;
    const held = await this.heldDevices(signal, new Set([session]));
    const reserved = (device: string | undefined): boolean => device === undefined || reserve === undefined || reserve(device);
    for (const candidate of await source.candidates(signal, skip)) {
      if (isHeld(candidate, held)) continue;
      const named = deviceKey(candidate);
      if (!reserved(named)) continue;
      const binding = candidate.deviceId === undefined ? await this.identify(candidate, signal, log) : candidate;
      // A name resolves to its id only here, and may be a device the worker drives already or another session holds.
      const id = deviceKey(binding);
      if (skip.has(id ?? '') || isHeld(binding, held)) continue;
      if (id !== named && !reserved(id)) continue;
      return obj({ ...binding, session });
    }
    return undefined;
  }

  /**
   * Boots a slot's device and starts the iOS automation runner on it. The app
   * is left to the first test's `app.open()`, which launches it with the
   * target's launch arguments and permissions: an open here would only be
   * relaunched by it.
   * `prepare` warms one slot after another, on purpose: workers booting at
   * once contend for the host and the daemon, and one cold boot pushes the
   * others past `launchTimeout`. Each slot warms under the session its worker
   * resumes. A device that cannot boot ends the run here, unless another
   * session refused a local device, which `prepare` then swaps for the next
   * free one. With none free, it keeps the device when the refusal was a
   * short-lived command's, else drops the slot while other slots remain.
   * An automation runner that is busy or wedged from an earlier run ends it
   * here too: the first attempt could only meet the same runner and fail its
   * first observation with the app blamed, and the message names the
   * recovery. Each slot logs one line of how long its boot and runner start
   * took, a failed step included.
   */
  private async warm(run: PreparedRun, slot: number, slots: number, binding: SlotBinding, session: string, info: PoolPrepareInfo, local: boolean): Promise<void> {
    // A refusal moves only a local device known by its id; any other is left to the first attempt.
    const movable = local && binding.deviceId !== undefined;
    const label = deviceLabel(binding) ?? `a booted ${this.options.platform} device`;
    const where = deviceSelection(this.options.platform, binding);
    const at = `session ${session} on ${label}`;
    const client = this.createClient(session, binding);
    // Held before its first command: a boot that fails still opened the session.
    run.warmed.set(session, client);
    info.log(`booting ${label} (${slot + 1} of ${slots})`);
    const took: string[] = [];
    let booted = false;
    let boot: Promise<unknown> | undefined;
    try {
      await timed(took, 'boot', () => runCommand('boot', () => (boot = client.devices.boot(bootRequest(where))), info.signal, at));
      booted = true;
      if (this.options.platform === 'ios') await timed(took, 'iOS runner', () => prepareRunner(client, where, info, at, movable));
    } catch (cause) {
      if (!booted && boot !== undefined && info.signal.aborted) run.closeAfter(boot, client);
      const holder = movable ? deviceHolder(cause) : undefined;
      if (holder === undefined || binding.deviceId === undefined || !(cause instanceof Error)) throw cause;
      // A short-lived command's claim after the boot ends with that command, so the worker's start may try the device again.
      throw new TakenDevice(binding.deviceId, `agent-device session "${holder}"`, cause, booted && isShortLivedClaim(cause));
    } finally {
      info.log(`${label}: ${took.join(', ')}`);
    }
  }
}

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
 * here; any other failure is logged and left to the first attempt.
 */
async function prepareRunner(client: AgentDeviceClient, where: DeviceSelection, info: PoolPrepareInfo, at: string, movable: boolean): Promise<void> {
  try {
    await runCommand('prepare ios-runner', () => client.command.prepare({ action: 'ios-runner', ...where }), info.signal, at);
  } catch (cause) {
    if (info.signal.aborted || isRunnerFailure(cause) || (movable && deviceHolder(cause) !== undefined)) throw cause;
    info.log(`${at}: automation runner not prepared (${message(cause)}); the first attempt starts it`);
  }
}

/**
 * This machine's tag in the sessions it names: a session on a daemon this
 * machine hosts may belong to a runner elsewhere that shares it, whose pid
 * says nothing here.
 */
const HOST = createHash('sha256').update(hostname()).digest('hex').slice(0, 6);

/** `h<host>-p<pid>`: the machine and the process that own a session this process names. */
const OWNER = `h${HOST}-p${process.pid}`;

/** What follows `<prefix>` in a session `sessionFor` named: `-h<host>-p<pid>`, the run, the target's hash, the slot, and a context's suffix. */
const OWNED_TAIL = /^-h([0-9a-f]{6})-p([1-9]\d*)(-[A-Za-z0-9._]+-t[0-9a-f]{8}-\d+)(?:-ctx-[0-9a-f]{8})?$/;

/** `-<run>-t<target hash>-<slot>`. The run id keeps no `-`, so no run id reads as another session's prefix and pid. */
function ownedTail(runId: string, slot: number, targetName: string): string {
  const target = createHash('sha256').update(targetName).digest('hex').slice(0, 8);
  return `-${runId.replaceAll(/[^A-Za-z0-9._]/g, '_')}-t${target}-${String(slot)}`;
}

/** The machine and process that own a session. */
interface SessionOwner {
  readonly host: string;
  readonly pid: number;
}

/** The owner and the worker's tail of a session named, start to end, in the shape `sessionFor` and `contextSessionFor` give under `prefix`. */
function ownedSession(session: string, prefix: string): (SessionOwner & { readonly tail: string }) | undefined {
  if (!session.startsWith(`${prefix}-h`)) return undefined;
  const match = OWNED_TAIL.exec(session.slice(prefix.length));
  return match === null ? undefined : { host: match[1]!, pid: Number(match[2]), tail: match[3]! };
}

/** `-h<host>-p<pid>-boot-<id>`: the session `identify` boots a device under to learn its id. */
const BOOT_TAIL = /^-h([0-9a-f]{6})-p([1-9]\d*)-boot-[0-9a-f]{8}$/;

/** The owner of a session `sessionFor`, `contextSessionFor`, or `identify` named under `prefix`. */
function sessionOwner(session: string, prefix: string): SessionOwner | undefined {
  const owned = ownedSession(session, prefix);
  if (owned !== undefined) return owned;
  if (!session.startsWith(`${prefix}-h`)) return undefined;
  const boot = BOOT_TAIL.exec(session.slice(prefix.length));
  return boot === null ? undefined : { host: boot[1]!, pid: Number(boot[2]) };
}

/** Whether a client without a connection of its own reaches this machine's daemon: agent-device takes a remote one from `AGENT_DEVICE_DAEMON_BASE_URL`. */
function ambientDaemonIsLocal(): boolean {
  return (process.env['AGENT_DEVICE_DAEMON_BASE_URL'] ?? '').trim() === '';
}

/** True when `session` is an e2e-owned session of this machine, under `prefix` or the default one, whose owner process is gone (`ESRCH`). */
function isDeadOwnedSession(session: string, prefix: string): boolean {
  const owner = sessionOwner(session, prefix) ?? sessionOwner(session, 'e2e');
  if (owner === undefined || owner.host !== HOST) return false;
  const { pid } = owner;
  if (!Number.isSafeInteger(pid) || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
