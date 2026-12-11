/**
 * What one worker slot drives, and how it travels from the run's `prepare`
 * to the worker's `start`. Every way a pool comes by devices (a configured
 * list, the booted devices it discovered, the leases a provider granted) is
 * one `DeviceSource` that ends in one `SlotBinding` per slot, so the worker
 * reads one shape, its `MobileWorkerData`, whatever produced it.
 */

import type { createAgentDeviceClient } from 'agent-device';
import { obj } from '@e2e-dev/core/engine';
import type { MobileApp } from './app.ts';
import type { MobilePlatform } from './options.ts';

type AgentDeviceClientConfig = NonNullable<Parameters<typeof createAgentDeviceClient>[0]>;

/** An agent-device daemon other than the local one. */
export interface DeviceDaemon {
  /** Base URL answering agent-device's `GET /health` and `POST /rpc`. */
  readonly baseUrl: string;
  /** Bearer token the daemon expects, when it wants one. */
  readonly authToken?: string | undefined;
}

/**
 * agent-device client configuration the worker's client is created with, on
 * top of the session name the engine owns and the `daemon` address: the lease
 * scope a daemon resolves a hosted device by (`tenant`, `runId`, `leaseId`,
 * `leaseBackend`, `leaseProvider`), the `stateDir` of a daemon other than the
 * default one, provider options. JSON data only, since it travels to the
 * worker through the environment; `session`, `daemonBaseUrl`,
 * `daemonAuthToken`, and the transport are not part of it.
 */
export type DeviceClientConfig = Omit<AgentDeviceClientConfig, 'session' | 'daemonBaseUrl' | 'daemonAuthToken' | 'daemonTransport'>;

/** How a worker's agent-device client reaches its device: which daemon, and with what configuration. */
export type DeviceConnection = Pick<SlotBinding, 'daemon' | 'client'>;

/** What one worker slot drives; `{}` leaves every choice to the local daemon. */
export interface SlotBinding {
  /** Device to select by name; absent, `deviceId` selects one, or the daemon picks a booted one. */
  readonly device?: string | undefined;
  /** Device to select by the id agent-device lists it under: a simulator UDID or an Android serial. */
  readonly deviceId?: string | undefined;
  /** The agent-device daemon to connect to; absent, the local one. */
  readonly daemon?: DeviceDaemon | undefined;
  /** Client configuration for that daemon; absent, the client's defaults. */
  readonly client?: DeviceClientConfig | undefined;
  /** App a provider already installed from `appPath`, so the worker installs nothing and opens this. */
  readonly installedApp?: string | undefined;
  /**
   * The slot's provider lease id. The engine uses it to retain healthy
   * sessions across worker replacement and to find the lease for `record`.
   */
  readonly leaseId?: string | undefined;
  /** The agent-device session the slot warmed under, once `prepare` named it; the worker resumes that session. */
  readonly session?: string | undefined;
}

/**
 * What `prepare` hands each worker: its device, and the session it drives
 * it under. JSON data only, since it crosses to the worker's process.
 */
export interface MobileWorkerData {
  /** The device, daemon, and client configuration the worker's session drives. */
  readonly binding: SlotBinding;
  /** The agent-device session the worker resumes: the one `prepare` warmed, named after the run and the slot. */
  readonly session: string;
  /** The run, for a device provider's recording of the lease. */
  readonly runId: string;
  /** The target, for a device provider's recording of the lease. */
  readonly targetName: string;
  /** Local device ids bound to this run's slots, so sibling contexts never take a recycling slot's device. */
  readonly reservedDevices?: readonly string[] | undefined;
}

/** What a device source binds from: the run's `prepare`, in the vocabulary a provider's request speaks. */
export interface PoolPrepareInfo {
  readonly runId: string;
  readonly targetName: string;
  readonly app: MobileApp;
  readonly projectRoot: string;
  /** Devices the run wants at most: the run's workers for the target, capped by a configured pool's size. */
  readonly slots: number;
  /** The run's environment: where a provider reads its token from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

/** What a device source releases with, once the run's last worker is gone. */
export interface PoolFinishInfo {
  readonly runId: string;
  readonly targetName: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  /** The cleanup budget left when the release starts, in milliseconds, when the dispose was given one. */
  readonly timeoutMs?: number | undefined;
  readonly log: (line: string) => void;
  /** Reports each rejected lease release while rollback is still waiting for the others. */
  readonly onReleaseFailure?: ((detail: string) => void) | undefined;
}

/**
 * What one `prepare` holds until it is disposed. A source registers how to
 * give back what `bind` acquired as soon as it acquires it, so a `bind` that
 * throws part-way is still released, and two runs sharing one engine never
 * release each other's devices.
 */
export interface PreparedRunLedger {
  /** Runs `release` once when the run's `prepare` result is disposed, or when the `prepare` fails. */
  onFinish(release: (info: PoolFinishInfo) => Promise<void>): void;
}

/** Where a pool's devices come from. `bind` runs once per run and target in `prepare`. */
export interface DeviceSource {
  /** Devices the source holds at most, when known before `prepare`. */
  readonly size?: number | undefined;
  /** One binding per worker slot the run will use, `info.slots` at most and never none. */
  bind(info: PoolPrepareInfo, run: PreparedRunLedger): Promise<readonly SlotBinding[]>;
}

/** What a binding's device is known by to the pool: its id, else the name it was configured by. */
export function deviceKey(binding: Pick<SlotBinding, 'device' | 'deviceId'>): string | undefined {
  return binding.deviceId ?? binding.device;
}

/** What a binding calls its device in progress and error lines: the name, else the id, else nothing. */
export function deviceLabel(binding: Pick<SlotBinding, 'device' | 'deviceId'> | undefined): string | undefined {
  return binding?.device ?? binding?.deviceId;
}

/** An Apple simulator UDID. */
const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
/** An Android emulator's adb serial. */
const EMULATOR_SERIAL = /^emulator-\d+$/;

/** The fields agent-device commands select a device by: the platform, then one of a name, a simulator UDID, or an Android serial. */
export interface DeviceSelection {
  readonly platform: MobilePlatform;
  readonly device?: string;
  readonly udid?: string;
  readonly serial?: string;
}

/** Whether a configured device string already reads as an id agent-device selects by: a simulator UDID or an emulator serial. */
export function readsAsDeviceId(device: string): boolean {
  return UDID.test(device) || EMULATOR_SERIAL.test(device);
}

/**
 * The selection agent-device commands take for a binding: an id the pool
 * discovered goes under the platform's id field (`udid` for a simulator,
 * `serial` for an Android device), a configured string too when it reads as
 * a UDID or an emulator serial, and any other string is a device name.
 */
export function deviceSelection(
  platform: MobilePlatform,
  binding: Pick<SlotBinding, 'device' | 'deviceId'> | undefined,
): DeviceSelection {
  const { device, deviceId } = binding ?? {};
  const id = deviceId ?? (device !== undefined && readsAsDeviceId(device) ? device : undefined);
  if (id === undefined) return obj({ platform, device });
  return platform === 'android' ? { platform, serial: id } : { platform, udid: id };
}

/**
 * The app a slot's `app.open()` launches: the target's `bundleId`, else the
 * app the build `appPath` installed, once the suite's `context.installApp()`
 * (or a device provider) has. `undefined` with a build nobody has installed
 * and no `bundleId`.
 */
export function pinnedApp(app: Pick<MobileApp, 'bundleId'>, installedApp: string | undefined): string | undefined {
  return app.bundleId ?? installedApp;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

/** A binding as JSON parses it back, or as a provider returned it: nothing the engine did not write is trusted. */
export function isSlotBinding(value: unknown): value is SlotBinding {
  if (typeof value !== 'object' || value === null) return false;
  const { device, deviceId, daemon, client, installedApp, leaseId, session } = value as Record<keyof SlotBinding, unknown>;
  return (
    isOptionalString(device) &&
    isOptionalString(deviceId) &&
    isOptionalString(installedApp) &&
    isOptionalString(leaseId) &&
    isOptionalString(session) &&
    (daemon === undefined || isDaemon(daemon)) &&
    (client === undefined || isClientConfig(client))
  );
}

/**
 * Reserved for the engine and the `daemon` field, where a provider's value would be
 * silently overruled; the transport is how the worker reaches the daemon, not a device fact.
 */
const RESERVED_CLIENT_KEYS: ReadonlySet<string> = new Set(['session', 'daemonBaseUrl', 'daemonAuthToken', 'daemonTransport']);

/** Plain JSON data with none of the reserved keys: what survives the environment and what the engine will not override. */
function isClientConfig(value: unknown): value is DeviceClientConfig {
  return isJsonObject(value) && Object.keys(value).every((key) => !RESERVED_CLIENT_KEYS.has(key));
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isJsonValue);
}

/** What survives `JSON.stringify` unchanged: a non-finite number would reach the worker as `null`. */
function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isJsonObject(value);
}

function isDaemon(value: unknown): value is DeviceDaemon {
  if (typeof value !== 'object' || value === null) return false;
  const { baseUrl, authToken } = value as Record<keyof DeviceDaemon, unknown>;
  return typeof baseUrl === 'string' && isOptionalString(authToken);
}
