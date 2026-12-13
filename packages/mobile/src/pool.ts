/**
 * The local devices one target drives: one simulator, emulator, or phone per
 * worker, each under an agent-device session named after the run and the
 * worker slot (`e2e-<runId>-<slot>`). A named `device` is a pool of one and a
 * list a pool of many; with no `device` the pool is every booted device of
 * the platform no other session holds, discovered in `prepare`; `E2E_DEVICE`
 * (`e2e run --device`) narrows the pool to one device. A `DeviceProvider`
 * leases hosted devices instead (`leased.ts`); the pool then only names the
 * sessions and finds the provider's recorder.
 *
 * Every run and every `launch()` has a run id of its own, so its sessions are
 * its own too: a device another run, a nested `launch()`, or a sibling
 * handle drives is claimed by a session of another name, which agent-device
 * lists (`claimedBy`) and refuses to hand over. `prepareLocal` binds one
 * device per worker, skips or moves off a device another session holds,
 * warms each once per run before any worker exists, and hands each worker
 * its `MobileWorkerData`. What it returns closes the sessions it warmed. A
 * worker that opens a second handle takes another free device with `acquire`.
 *
 * With `externallyManaged`, the target's one slot drives the session the
 * `session` option names, which something outside the run opened:
 * `prepareAttached` (or `prepareLeased`, for a provider's lease) checks it is
 * open and binds the device it lists, but never boots that device, starts
 * its runner, or closes the session.
 */

import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { ConfigurationError, EngineError, type EngineDisposeOptions, type EnginePrepareResult } from '@e2e-dev/core/engine';
import { obj } from './objects.ts';
import {
  deviceKey,
  deviceLabel,
  deviceSelection,
  readsAsDeviceId,
  type MobileWorkerData,
  type PoolPrepareInfo,
  type SlotBinding,
} from './bindings.ts';
import { deviceHolder, isShortLivedClaim, runCommand } from './errors.ts';
import type { AgentDeviceClient, MobileOptions, MobilePlatform, ClientFactory } from './options.ts';
import { asDeviceProvider, type DeviceProvider, type RecordingDeviceProvider } from './provider.ts';
import { bootRequest, rollback, unclosedSessions, warmSession, WarmedSessions } from './warm.ts';

/** One open session as agent-device's session list reports it. */
type AgentDeviceSession = Awaited<ReturnType<AgentDeviceClient['sessions']['list']>>[number];
/** The environment variable `e2e run --device` sets: the one local device a run drives. */
const DEVICE_VARIABLE = 'E2E_DEVICE';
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
/** Whether a binding selects, by id, a device another session holds. */
function isHeld(binding: SlotBinding, held: ReadonlySet<string>): boolean {
  return binding.deviceId !== undefined && held.has(binding.deviceId);
}

/** Whether a binding drives a device on this machine's own daemon, rather than a provider's lease. */
export function isLocal(binding: SlotBinding): boolean {
  return binding.daemon === undefined && binding.client === undefined && binding.leaseId === undefined;
}

/** Where a local pool's devices come from: a configured list, or the booted devices. */
interface LocalSource {
  /** Devices the source holds at most, when known before `prepare`. */
  readonly size?: number | undefined;
  /** One binding per worker slot the run will use, `info.slots` at most and never none. */
  bind(info: PoolPrepareInfo): Promise<readonly SlotBinding[]>;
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
 * Closes every session a local `prepare` warmed. Under the default prefix a
 * session left open holds its device from the next run, so one that did not
 * close fails the dispose and names the recovery. Under a custom prefix the
 * user owns the sessions and a close that timed out is logged, unless this
 * is the rollback of a failed `prepare`, which reports all it could not undo.
 */
async function closeWarmed(
  sessions: WarmedSessions,
  { signal, timeoutMs }: EngineDisposeOptions,
  report: { readonly heldDevices: boolean; readonly rollback: boolean; readonly log: (line: string) => void },
): Promise<void> {
  const closes = await sessions.close(signal, timeoutMs);
  const unclosed = unclosedSessions(closes);
  if (unclosed !== undefined && report.heldDevices) {
    throw new EngineError('ENGINE_FAILURE', `${unclosed}. Release each held device with \`npx agent-device close --session <name>\``, { retryable: false });
  }
  if (unclosed !== undefined && report.rollback) throw new EngineError('ENGINE_FAILURE', unclosed, { retryable: false });
  for (const { session, reason } of closes) {
    if (reason === null) report.log(`agent-device close timed out for session "${session}"`);
  }
}

/**
 * One target's devices as every process of a run sees them: the local pool
 * when the `device` option names local devices (or none), the provider when
 * it names one, and in both cases the session names.
 */
export class DevicePool {
  /** The session `externallyManaged` attaches to, which the engine never boots, prepares, or closes; `undefined` when it opens its own. */
  readonly attached: string | undefined;
  /** The local devices the target drives; `undefined` when a provider leases them or the session is attached. */
  private readonly local: LocalSource | undefined;
  /** The device `device` names for an attached session without a provider, which `attach` checks against the session. */
  private readonly attachedDevice: string | undefined;
  /** The provider that leases the target's devices; `undefined` for a local pool. */
  readonly provider: DeviceProvider | undefined;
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
    const { device } = options;
    this.attached = attachedSession(options);
    const local = device === undefined || typeof device === 'string' || isDeviceList(device);
    this.provider = local ? undefined : asDeviceProvider(device);
    this.local = local && this.attached === undefined ? this.localSource(device) : undefined;
    this.attachedDevice = this.attached !== undefined && typeof device === 'string' ? namedDevice(device) : undefined;
  }

  /** Whether the pool drives devices on this machine's own daemon, rather than a provider's leases. */
  get drivesLocalDevices(): boolean {
    return this.local !== undefined;
  }

  /** The source a local `device` option names: a configured pool, or the booted devices. */
  private localSource(device: string | readonly string[] | undefined): LocalSource {
    const { platform } = this.options;
    if (device === undefined) return new BootedDevices(platform, this.inventory, (runId, slot, targetName) => this.sessionFor(runId, slot, targetName));
    if (typeof device === 'string') return new ConfiguredDevices([namedDevice(device)], platform, this.inventory);
    if (device.length === 0) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        'mobile: `device` is an empty pool; name at least one simulator or emulator, or omit it to use every booted one',
      );
    }
    return new ConfiguredDevices(device.map(namedDevice), platform, this.inventory);
  }

  /**
   * The local source this run binds from: the one device `E2E_DEVICE` names
   * when it is set, else the configured one; `undefined` when a provider
   * leases the devices, since a lease has no device to name. Read when the
   * run starts, so a `launch()` in a test reads the variable its own run was
   * given.
   */
  private runSource(): LocalSource | undefined {
    const named = process.env[DEVICE_VARIABLE];
    if (named === undefined || named.trim() === '' || this.local === undefined) return this.local;
    return new ConfiguredDevices([named], this.options.platform, this.inventory);
  }

  /**
   * The binding an attached session without a provider starts from: the
   * device `E2E_DEVICE` names when it is set, else the configured one, else
   * none. `attach` checks it against the device the session lists.
   */
  private attachedBinding(): SlotBinding {
    const named = process.env[DEVICE_VARIABLE];
    const device = named === undefined || named.trim() === '' ? this.attachedDevice : named;
    return device === undefined ? {} : { device };
  }

  /**
   * The device provider when its service records the devices it leases,
   * in every process: the pool is built from the options in the runner and
   * in each worker alike. `undefined` for a local pool, or a provider
   * without `record`.
   */
  get recorder(): RecordingDeviceProvider | undefined {
    return this.provider?.record === undefined ? undefined : (this.provider as RecordingDeviceProvider);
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
    if (this.local === undefined || !ambientDaemonIsLocal()) return devices;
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
   * Binds a local device to every worker the run will use, at most
   * `info.slots`, and warms each, once per run and outside every launch
   * budget, so a worker's `start` finds a booted device. A device another
   * live session holds is swapped for the next free one, or its slot dropped
   * while others remain. A target nothing runs on binds nothing. A `prepare`
   * that fails part-way closes what it warmed, within 30 seconds, before it
   * rethrows.
   */
  async prepareLocal(info: PoolPrepareInfo): Promise<EnginePrepareResult<MobileWorkerData>> {
    const source = this.runSource();
    if (source === undefined) throw new EngineError('ENGINE_FAILURE', 'a device provider\'s target prepares through its leases, not the local pool', { retryable: false });
    const slots = Math.min(info.slots, source.size ?? info.slots);
    if (slots <= 0) return {};
    const sessions = new WarmedSessions(info.log);
    const report = { heldDevices: this.options.session === undefined, log: info.log };
    try {
      const workers = await this.placeAll(sessions, source, { ...info, slots });
      return { workers, dispose: (options) => closeWarmed(sessions, options, { ...report, rollback: false }) };
    } catch (cause) {
      throw await rollback(cause, (options) => closeWarmed(sessions, options, { ...report, rollback: true }), info.log);
    }
  }

  /**
   * Binds the one worker of an externally managed session a provider does
   * not lease (`attach`): no daemon started, no device booted, no runner
   * started, and nothing closed. Its dispose releases the session's claim.
   */
  async prepareAttached(info: PoolPrepareInfo): Promise<EnginePrepareResult<MobileWorkerData>> {
    if (this.attached === undefined || this.provider !== undefined) throw new EngineError('ENGINE_FAILURE', 'only an externally managed session without a device provider prepares by attaching', { retryable: false });
    const slots = this.attachedSlots(info);
    if (slots <= 0) return {};
    const claims: (() => void)[] = [];
    const release = (): void => {
      for (const releaseClaim of claims.splice(0)) releaseClaim();
    };
    try {
      const worker = await this.attach(this.attachedBinding(), info, (releaseClaim) => claims.push(releaseClaim));
      return { workers: [worker], dispose: async () => release() };
    } catch (cause) {
      release();
      throw cause;
    }
  }

  /** How many workers an attached session runs: one, or none for a target nothing runs on; logs the workers it drops. */
  attachedSlots(info: PoolPrepareInfo): number {
    if (this.attached !== undefined && info.slots > 1) info.log(`session ${this.attached} is externally managed, so the target runs 1 worker of ${info.slots}`);
    return Math.min(info.slots, 1);
  }

  /**
   * Slot 0's worker, bound to the device the externally managed session
   * drives on `binding`'s daemon (`attachedDevice`). The session's claim
   * (`claimAttachment`) goes to `hold` before the lookup is sent, for the
   * caller to release once the run is done with the session, failed or not;
   * a lookup still in flight then, such as a cancelled one, keeps it until
   * that lookup settles. A provider's lease keeps the device it reported,
   * which its `record` is handed back. Neither warmed nor closed: the
   * session's owner booted its device, and the first attempt opens the app.
   */
  async attach(binding: SlotBinding, info: PoolPrepareInfo, hold: (release: () => void) => void): Promise<MobileWorkerData> {
    const session = this.sessionFor(info.runId, 0, info.targetName);
    const claimed = claimAttachment(session, binding, `${info.runId}\n${info.targetName}`);
    const lookups = new Set<Promise<unknown>>();
    hold(() => {
      if (lookups.size === 0) claimed();
      else void Promise.allSettled(lookups).then(claimed);
    });
    const list = (): Promise<unknown> => {
      const lookup = this.createClient(session, binding).sessions.list();
      lookups.add(lookup);
      const settle = (): void => void lookups.delete(lookup);
      lookup.then(settle, settle);
      return lookup;
    };
    const listed = await runCommand('session list', list, info.signal, `session ${session}`);
    const device = attachedDevice(listed, session, this.options.platform, binding);
    const bound = binding.leaseId === undefined ? { ...binding, deviceId: device.id } : binding;
    info.log(`attached to session ${session} on ${deviceLabel(bound) ?? 'its device'}`);
    return { binding: obj({ ...bound, session }), session, runId: info.runId, targetName: info.targetName };
  }

  /** Places and warms every slot in order, moving a slot whose device another session holds. */
  private async placeAll(sessions: WarmedSessions, source: LocalSource, info: PoolPrepareInfo): Promise<MobileWorkerData[]> {
    const bindings = [...(await source.bind(info))];
    const own = new Set(bindings.map((_, slot) => this.sessionFor(info.runId, slot, info.targetName)));
    const taken = new Set<string>();
    const workers: MobileWorkerData[] = [];
    let slot = 0;
    // Each refusal adds a device `candidates` never returns, so a slot runs out of devices rather than looping.
    while (slot < bindings.length) {
      // A configured name resolves to its id only in `place`; both mark the refused device.
      const configured = deviceKey(bindings[slot]!);
      try {
        workers[slot] = await this.place(sessions, slot, bindings, info);
        slot++;
      } catch (cause) {
        if (!(cause instanceof TakenDevice)) throw cause;
        taken.add(cause.deviceId);
        if (configured !== undefined) taken.add(configured);
        info.log(`${cause.deviceId} is held by ${cause.holder}; trying the next free device`);
        const driven = new Set(bindings.filter((_, other) => other !== slot).map((binding) => deviceKey(binding) ?? ''));
        const held = await this.heldDevices(info.signal, own);
        const next = (await source.candidates(info.signal, taken)).find((binding) => !driven.has(deviceKey(binding) ?? '') && !isHeld(binding, held));
        if (next !== undefined) {
          // A short-lived refusal kept the slot's session in case the slot stayed; it moves, so that session goes.
          if (cause.kept !== undefined) await sessions.abandon(cause.kept.session, info.signal);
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
  private async place(sessions: WarmedSessions, slot: number, bindings: SlotBinding[], info: PoolPrepareInfo): Promise<MobileWorkerData> {
    let binding = bindings[slot]!;
    if (binding.deviceId === undefined) {
      binding = await this.identify(binding, info.signal, info.log);
      bindings[slot] = binding;
    }
    const session = this.sessionFor(info.runId, slot, info.targetName);
    const worker: MobileWorkerData = { binding: obj({ ...binding, session }), session, runId: info.runId, targetName: info.targetName };
    try {
      await this.warm(sessions, slot, bindings.length, binding, session, info);
    } catch (cause) {
      if (cause instanceof TakenDevice) {
        // Only a refused slot moves; any other failure leaves its session to the bounded rollback.
        if (cause.passing) cause.kept = worker;
        else await sessions.abandon(session, info.signal);
      }
      throw cause;
    }
    return worker;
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
    // An attached session is the worker's own device; its start checks that the session is open.
    if (this.attached !== undefined && this.provider === undefined) return primary ? obj({ ...this.attachedBinding(), session }) : undefined;
    const source = primary ? this.runSource() : this.local;
    if (source === undefined) return undefined;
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
   * Warms one slot (`warmSession`). `prepareLocal` warms one slot after
   * another, on purpose: workers booting at once contend for the host and the
   * daemon, and one cold boot pushes the others past `launchTimeout`. A device
   * that cannot boot ends the run, unless another session refused a device
   * known by its id: that is a `TakenDevice`, which `placeAll` swaps for the
   * next free one. With none free, it keeps the device when the refusal was a
   * short-lived command's, else drops the slot while other slots remain.
   */
  private async warm(sessions: WarmedSessions, slot: number, slots: number, binding: SlotBinding, session: string, info: PoolPrepareInfo): Promise<void> {
    const movable = binding.deviceId !== undefined;
    const progress = { booted: false };
    try {
      await warmSession(sessions, this.createClient(session, binding), { platform: this.options.platform, binding, session, slot, slots, movable }, info, progress);
    } catch (cause) {
      const holder = movable ? deviceHolder(cause) : undefined;
      if (holder === undefined || binding.deviceId === undefined || !(cause instanceof Error)) throw cause;
      // A short-lived command's claim after the boot ends with that command, so the worker's start may try the device again.
      throw new TakenDevice(binding.deviceId, `agent-device session "${holder}"`, cause, progress.booted && isShortLivedClaim(cause));
    }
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
export function ambientDaemonIsLocal(): boolean {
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
