import { createHash, randomUUID } from 'node:crypto';
import { ConfigurationError, EngineError, rejectUnknownOptions, TestError, type EngineProvisionResult } from '@e2e-dev/core/engine';
import { isApksimId, isEmulatorSerial, readsAsDeviceId, reservationId, type MobileResource, type PoolPrepareInfo, type SlotBinding } from './bindings.ts';
import { withDevice, type DeviceAccess } from './connection.ts';
import type { MobileDriver } from './driver.ts';
import { answered, isHeldElsewhere, runCommand } from './errors.ts';
import type { MobileOptions, MobilePlatform } from './options.ts';
import { asDeviceProvider, type DeviceProvider } from './provider.ts';
import type { DeviceInfo, DeviceList } from './wire.ts';

const DEVICE_VARIABLE = 'E2E_DEVICE';
const LIST_MS = 60_000;
const BOOT_MS = 300_000;

type PoolDevice = Pick<DeviceInfo, 'id' | 'name' | 'booted'> & Partial<Pick<DeviceInfo, 'kind' | 'osVersion'>>;

export function listDevices(driver: MobileDriver, platform: MobilePlatform, signal: AbortSignal): Promise<DeviceList> {
  return runCommand('list devices', async () => answered(await driver.listDevices(platform, { signal, timeoutMs: LIST_MS })), signal);
}

export function isDeviceList(device: unknown): device is readonly string[] {
  return Array.isArray(device);
}

function normalizeDeviceName(name: string): string {
  return name.trim().toLowerCase().replaceAll(/[\s_]+/g, ' ');
}

function newerFirst(a: PoolDevice, b: PoolDevice): number {
  const [left, right] = [a, b].map(({ osVersion }) => (osVersion ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0)) as [number[], number[]];
  for (let part = 0; part < Math.max(left.length, right.length); part += 1) {
    const difference = (right[part] ?? 0) - (left[part] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.name.localeCompare(b.name);
}

function formRank({ kind, name }: PoolDevice): number {
  if (kind === 'tv') return 2;
  return /\bipad\b/i.test(name) ? 1 : 0;
}

function firstToBoot(devices: readonly PoolDevice[]): PoolDevice | undefined {
  const offline = ({ id }: PoolDevice): number => Number(isEmulatorSerial(id));
  return devices.filter(({ kind }) => kind !== 'device').toSorted((a, b) => offline(a) - offline(b) || formRank(a) - formRank(b) || newerFirst(a, b))[0];
}

export function findDevice<Device extends PoolDevice>(named: string, listed: readonly Device[], taken: readonly Device[] = []): Device | undefined {
  const id = named.toLowerCase();
  const byId = listed.find((device) => device.id.toLowerCase() === id);
  if (byId !== undefined) return byId;
  const name = normalizeDeviceName(named);
  return listed
    .filter((device) => normalizeDeviceName(device.name) === name)
    .toSorted((a, b) => Number(taken.includes(a)) - Number(taken.includes(b)) || Number(b.booted) - Number(a.booted) || newerFirst(a, b))[0];
}

function formatDevice({ id, name }: PoolDevice): string {
  return name === id ? name : `${name} (${id})`;
}

function namedDevice(device: unknown): string {
  if (typeof device !== 'string' || device.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `device` names a simulator, emulator, or phone by name, UDID, or serial, and must not be blank; omit it to use every booted one');
  }
  return device;
}

function isCi(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env['CI']?.trim().toLowerCase();
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

type DeviceInventory = (signal: AbortSignal) => Promise<DeviceList>;

interface LocalSource {
  readonly size?: number | undefined;
  devices(signal: AbortSignal): Promise<readonly PoolDevice[]>;
}

class ConfiguredDevices implements LocalSource {
  constructor(
    private readonly names: readonly string[],
    private readonly platform: MobilePlatform,
    private readonly inventory: DeviceInventory,
  ) {}

  get size(): number {
    return this.names.length;
  }

  async devices(signal: AbortSignal): Promise<readonly PoolDevice[]> {
    const { devices, warnings } = this.names.every(readsAsDeviceId) ? { devices: [], warnings: [] } : await this.inventory(signal);
    const chosen: PoolDevice[] = [];
    for (const name of this.names) {
      const found = findDevice(name, devices, chosen) ?? (readsAsDeviceId(name) ? { id: name, name, booted: false } : undefined);
      if (found === undefined) {
        const here = devices.length === 0 ? `no ${this.platform} device is here` : `the ${this.platform} devices here are ${devices.map(formatDevice).join(', ')}`;
        throw new ConfigurationError('INVALID_CONFIG', `mobile: no device is named ${JSON.stringify(name)}; ${[here, ...warnings].join('. ')}`);
      }
      if (!chosen.some(({ id }) => id === found.id)) chosen.push(found);
    }
    return chosen;
  }
}

class BootedDevices implements LocalSource {
  constructor(
    private readonly platform: MobilePlatform,
    private readonly inventory: DeviceInventory,
  ) {}

  async devices(signal: AbortSignal): Promise<readonly PoolDevice[]> {
    const { devices: listed, warnings } = await this.inventory(signal);
    const devices = listed.filter(({ id }) => !isApksimId(id));
    const booted = devices.filter((device) => device.booted);
    if (booted.length > 0) return booted;
    const next = firstToBoot(devices);
    if (next !== undefined) return [next];
    const unready = devices.length === 0 ? '' : ` (${devices.map(formatDevice).join(', ')} cannot be reached: connect it, unlock it, and trust this computer)`;
    const problem = `no ${this.platform} device is here to drive${unready}; create a ${this.platform === 'ios' ? 'simulator in Xcode' : 'virtual device in Android Studio'}, or connect a phone`;
    const instances = listed.filter(({ id }) => isApksimId(id)).map(({ id }) => id);
    const unchosen = instances.length === 0 ? [] : [`apksim runs apps with no sandbox, so set \`device\` to use ${instances.join(' or ')}`];
    throw new ConfigurationError('TEST_SETUP_FAILED', [problem, ...unchosen, ...warnings].join('. '));
  }
}

interface AcquireOptions {
  readonly primary?: boolean;
  readonly device?: string | undefined;
  readonly reserve?: ((device: string) => boolean) | undefined;
}

export class DevicePool {
  private readonly local: LocalSource | undefined;
  readonly provider: DeviceProvider | undefined;
  readonly access: DeviceAccess;

  constructor(
    private readonly options: MobileOptions,
    driver: MobileDriver,
  ) {
    const { device } = options;
    const local = device === undefined || typeof device === 'string' || isDeviceList(device);
    this.provider = local ? undefined : asDeviceProvider(device);
    this.access = { options, driver, provider: this.provider };
    this.local = local ? this.localSource(device) : undefined;
  }

  get drivesLocalDevices(): boolean {
    return this.local !== undefined;
  }

  reservations(ids: readonly string[] = []): ReadonlySet<string> {
    return new Set(ids.map((id) => reservationId(this.options.platform, id)));
  }

  launchDevice(overrides: object | undefined): string | undefined {
    if (overrides === undefined) return undefined;
    rejectUnknownOptions('mobile launch', overrides, ['device']);
    if (!('device' in overrides) || typeof overrides.device !== 'string' || overrides.device.trim() === '') {
      throw new TestError('INVALID_ARGUMENT', 'mobile launch needs a non-empty device name or id');
    }
    if (!this.drivesLocalDevices) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'cannot select a local device on a leased target');
    return overrides.device;
  }

  sessionFor(runId: string, slot: number, targetName: string): string {
    const trimmed = this.options.session?.trim();
    const prefix = trimmed === undefined || trimmed === '' ? 'e2e' : trimmed;
    const target = createHash('sha256').update(targetName).digest('hex').slice(0, 8);
    return `${prefix}-${runId.replaceAll(/[^A-Za-z0-9._]/g, '_')}-t${target}-${String(slot)}`;
  }

  contextSessionFor(session: string): string {
    return `${session}-ctx-${randomUUID().slice(0, 8)}`;
  }

  async prepareLocal(info: PoolPrepareInfo): Promise<EngineProvisionResult<MobileResource>> {
    const source = this.runSource(info.device);
    if (source === undefined) throw new EngineError('ENGINE_FAILURE', 'a device provider\'s target prepares through its leases, not the local pool', { retryable: false });
    const slots = Math.min(info.slots, source.size ?? info.slots);
    if (slots <= 0) return {};
    const devices = await source.devices(info.signal);
    const eligible = devices.filter(({ id }) => !this.isReserved(id, info));
    if (source.size === undefined && isCi(info.env) && eligible.length > slots) await this.refuseChoice(eligible, slots, info);
    const resources = await this.place(devices, slots, info);
    const ids = resources.flatMap(({ binding }) => binding.deviceId ?? []);
    return { resources, reservedResources: [...this.reservations(ids)] };
  }

  async acquire(skip: ReadonlySet<string>, signal: AbortSignal, log: (line: string) => void, { primary = false, device, reserve = () => true }: AcquireOptions = {}): Promise<SlotBinding | undefined> {
    const skipped = (id: string): boolean => skip.has(id) || skip.has(reservationId(this.options.platform, id));
    if (device !== undefined && skipped(device)) return undefined;
    const source = primary || device !== undefined ? this.runSource(device) : this.local;
    if (source === undefined) return undefined;
    for (const candidate of await source.devices(signal)) {
      if (skipped(candidate.id) || !reserve(candidate.id)) continue;
      const ready = candidate.booted ? candidate : await this.boot(candidate, signal, log);
      if (ready.id !== candidate.id && (skipped(ready.id) || !reserve(ready.id))) continue;
      return { deviceId: ready.id, device: ready.name };
    }
    return undefined;
  }

  private localSource(device: string | readonly string[] | undefined): LocalSource {
    const { platform } = this.options;
    const inventory: DeviceInventory = (signal) => listDevices(this.access.driver, platform, signal);
    if (device === undefined) return new BootedDevices(platform, inventory);
    if (typeof device === 'string') return new ConfiguredDevices([namedDevice(device)], platform, inventory);
    if (device.length === 0) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        'mobile: `device` is an empty pool; name at least one simulator or emulator, or omit it to use every booted one',
      );
    }
    return new ConfiguredDevices(device.map(namedDevice), platform, inventory);
  }

  private runSource(named = process.env[DEVICE_VARIABLE]): LocalSource | undefined {
    if (named === undefined || named.trim() === '' || this.local === undefined) return this.local;
    return this.localSource(named);
  }

  private isReserved(id: string, { reservedDevices }: PoolPrepareInfo): boolean {
    return reservedDevices?.has(reservationId(this.options.platform, id)) === true;
  }

  private async refuseChoice(devices: readonly PoolDevice[], slots: number, info: PoolPrepareInfo): Promise<void> {
    const free: PoolDevice[] = [];
    for (const device of devices) {
      try {
        await this.check(device, info.signal);
        free.push(device);
      } catch (cause) {
        if (!isHeldElsewhere(cause)) throw cause;
      }
    }
    if (free.length <= slots) return;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${free.length} free booted ${this.options.platform} device(s) match, but this run only needs ${slots} worker slot(s) (${free.map(formatDevice).join(', ')}); in CI, set \`device\` on the target or pass \`--device\` (\`E2E_DEVICE\`) to choose one (fewer runnable work units reduce slots below \`workers\`)`,
    );
  }

  private async place(devices: readonly PoolDevice[], slots: number, info: PoolPrepareInfo): Promise<MobileResource[]> {
    const resources: MobileResource[] = [];
    const placed = new Set<string>();
    let refusal: Error | undefined;
    const reserved = (id: string): Error => new ConfigurationError('UNSUPPORTED_CAPABILITY', `device ${id} is reserved for a worker in this run`);
    for (const device of devices) {
      if (resources.length === slots) break;
      if (this.isReserved(device.id, info)) {
        refusal ??= reserved(device.id);
        continue;
      }
      const took: string[] = [];
      const label = formatDevice(device);
      info.log(`preparing ${label} (${resources.length + 1} of ${slots})`);
      try {
        const ready = await timed(took, 'boot', () => this.boot(device, info.signal, device.booted ? () => {} : info.log));
        if (placed.has(ready.id) || this.isReserved(ready.id, info)) {
          refusal ??= reserved(ready.id);
          continue;
        }
        await timed(took, 'driver', () => this.check(ready, info.signal));
        placed.add(ready.id);
        const session = this.sessionFor(info.runId, resources.length, info.targetName);
        resources.push({ binding: { deviceId: ready.id, device: ready.name }, session, runId: info.runId, targetName: info.targetName });
      } catch (cause) {
        if (!isHeldElsewhere(cause)) throw cause;
        refusal = cause as Error;
        info.log(`another session drives ${label}; trying the next free device`);
      } finally {
        if (took.length > 0) info.log(`${label}: ${took.join(', ')}`);
      }
    }
    if (resources.length > 0) {
      const others = devices.filter(({ id }) => !placed.has(id));
      if (others.length > 0) info.log(`driving ${resources.length} ${this.options.platform} device(s); not driving ${others.map(formatDevice).join(', ')}`);
      return resources;
    }
    if (refusal === undefined) throw new EngineError('ENGINE_FAILURE', `no ${this.options.platform} device is free for this run`, { retryable: false });
    if (info.device !== undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', refusal.message, { cause: refusal });
    if (refusal instanceof ConfigurationError) throw refusal;
    throw new EngineError(
      'ENGINE_FAILURE',
      `${refusal.message.replace(/\.$/, '')}; no other ${this.options.platform} device in the pool is free: boot another one, close the session that holds it, or name a free one in the target's \`device\` option`,
      { retryable: false, cause: refusal },
    );
  }

  private boot(device: PoolDevice, signal: AbortSignal, log: (line: string) => void): Promise<PoolDevice> {
    const label = formatDevice(device);
    log(`booting ${label}`);
    const { driver } = this.access;
    return runCommand(`boot ${label}`, async () => answered(await driver.bootDevice(this.options.platform, device.id, { signal, timeoutMs: BOOT_MS })), signal);
  }

  private check({ id, name }: PoolDevice, signal: AbortSignal): Promise<void> {
    return withDevice(this.access, { deviceId: id, device: name }, signal, async () => {});
  }
}

async function timed<T>(took: string[], name: string, step: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await step();
  } finally {
    took.push(`${name} ${((performance.now() - start) / 1000).toFixed(1)}s`);
  }
}
