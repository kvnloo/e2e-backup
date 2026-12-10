/**
 * The seam a hosted device service plugs into: a `DeviceProvider` leases one
 * device per worker slot for the run and hands back the agent-device daemon
 * that drives it. The engine acquires in `prepare`, drives each lease from
 * its worker, and releases when the run disposes what `prepare` returned, on
 * every exit path. A provider whose
 * service records its devices records an attempt's video in place of
 * agent-device, from the worker that drives the lease. Nothing here
 * knows any vendor: a hosted simulator service, a device farm, or a daemon on
 * a machine down the hall are each one small provider in user code.
 */

import path from 'node:path';
import {
  ConfigurationError,
  ENGINE_ERROR_CODES,
  EngineError,
  isE2EError,
  isProviderRecording,
  obj,
  type EngineErrorCode,
  type EngineStorageData,
  type ProviderRecordContext,
  type ProviderRecording,
} from '@e2e-dev/core/engine';
import { isSlotBinding, type DeviceClientConfig, type DeviceDaemon, type DeviceSource, type PoolFinishInfo, type PoolPrepareInfo, type PreparedRunLedger, type SlotBinding } from './bindings.ts';
import { message } from './errors.ts';
import { installedPackage } from './lease/package.ts';
import { isLink } from './links.ts';
import { cancelled } from './support.ts';
import type { MobileOptions, MobilePlatform } from './options.ts';

/** What the engine asks a provider for: one device for one worker slot of a run. */
export interface DeviceRequest {
  /** Platform the target's device must run. */
  readonly platform: MobilePlatform;
  /** The run id, for naming the session at the provider. */
  readonly runId: string;
  /** The target the device serves. */
  readonly targetName: string;
  /** Worker slot the device serves, `0` to `slots - 1`; `slots` leases are acquired at once. */
  readonly slot: number;
  /** Devices the run acquires for this target, in all. */
  readonly slots: number;
  /**
   * The agent-device version this engine's client speaks, for a provider
   * that picks the daemon version it starts: a daemon of another version may
   * answer the same commands differently.
   */
  readonly agentDeviceVersion: string;
  /** The target's `app.bundleId`: the bundle id or package `app.open()` launches, when the config names one. */
  readonly app?: string | undefined;
  /**
   * The build the engine would install (the target's `app.appPath`),
   * resolved to an absolute path, when the config names one. A provider that installs it itself (uploading it,
   * or naming a build it already hosts) reports `installedApp` on the lease
   * and the engine skips its own install.
   */
  readonly appPath?: string | undefined;
  /** The directory the config's relative paths resolve against: where a provider reads project files, never `process.cwd()`. */
  readonly projectRoot: string;
  /** The run's environment: where a provider reads its token from, never `process.env`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Aborts on interrupt only; acquiring has no budget of its own. */
  readonly signal: AbortSignal;
  /** Reports one line of progress to the run's reporter (a session URL to watch). */
  readonly log: (line: string) => void;
}

/**
 * One leased device, as `acquire` returns it and `release` gets it back.
 * JSON data only: a lease travels from the runner process to the worker that
 * drives it through the environment.
 */
export interface DeviceLease extends Omit<SlotBinding, 'leaseId' | 'session'> {
  /**
   * The provider's handle on the lease (a session id); named in progress
   * lines and handed back to `release`. A provider may keep further fields on
   * the object it returns: `release` gets that same object, while only the
   * fields declared here travel to the worker, and `record` gets those.
   */
  readonly id: string;
  /**
   * The agent-device daemon the worker connects to instead of its local one.
   * A lease names a daemon, `client` configuration, or both.
   */
  readonly daemon?: DeviceDaemon | undefined;
  /**
   * agent-device client configuration the worker's client is created with:
   * how a daemon that runs agent-device's own device-cloud runtimes tells the
   * leased device apart, as its `leases.allocate` returned it (`tenant`,
   * `runId`, `leaseId`, `leaseBackend`, `leaseProvider`), or the `stateDir` of
   * a daemon the provider started. JSON data only; `session`, `daemonBaseUrl`,
   * and `daemonAuthToken` are refused, the engine and `daemon` own those.
   */
  readonly client?: DeviceClientConfig | undefined;
  /** Device to select inside that daemon by name, when it hosts more than one. */
  readonly device?: string | undefined;
  /** Device to select inside that daemon by the id agent-device lists it under: a simulator UDID or an Android serial. */
  readonly deviceId?: string | undefined;
  /**
   * Bundle id or package of the app the provider installed from the
   * request's `appPath`, and only then: with it the engine installs nothing
   * and, without an `app.bundleId`, `app.open()` launches this app. A lease
   * reporting one for a request without `appPath` fails the run.
   */
  readonly installedApp?: string | undefined;
}

/** Handed to `release`, once per lease at the end of the run. */
export interface DeviceReleaseContext {
  readonly runId: string;
  readonly targetName: string;
  /** The run's environment, the same `acquire` saw. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Aborts when the cleanup budget is spent. */
  readonly signal: AbortSignal;
  /** Remaining cleanup budget in milliseconds when `release` starts. */
  readonly timeoutMs?: number | undefined;
  readonly log: (line: string) => void;
}

/**
 * A source of hosted devices. `acquire` is called once per worker slot, for
 * every slot at once; `release` once per lease acquired, at the end of the
 * run, also after an `acquire` of another slot failed. Both run in the
 * runner process, so a provider may keep state between them. `record` runs
 * in the worker that drives the lease, which may be another process, so it
 * must not rely on state `acquire` kept.
 */
export interface DeviceProvider {
  /** Label in progress lines and error messages. */
  readonly name: string;
  acquire(request: DeviceRequest): Promise<DeviceLease>;
  release(lease: DeviceLease, context: DeviceReleaseContext): Promise<void>;
  /**
   * Records the leased device for an attempt that records video, in place of
   * the engine's agent-device screen recording: the service's own recording
   * of the device, called from the worker when the attempt starts its video.
   * A provider that cannot record its devices leaves it out, and the engine
   * records with agent-device. `lease` is the lease as it traveled to the
   * worker: its `id` and the other fields declared on `DeviceLease`, never
   * what else the provider kept on the object `acquire` returned.
   * `ProviderRecording` comes from `@e2e-dev/core/engine`: its `stop` writes a file
   * into the directory it is given, or names a recording the service keeps
   * by URL.
   */
  record?(lease: DeviceLease, context: ProviderRecordContext): Promise<ProviderRecording>;
  /**
   * Optional storage hooks for leased devices: reads, replaces, and clears
   * persisted app storage in the worker process that drives the lease.
   * Implementing `storage` declares `handle.storage` on handles opened on this
   * provider's devices, enabling `test.setup`, `session.save()`, `{ session }`,
   * and `@e2e-dev/core` `saveState()` / `newSession({ state })`; leaving it
   * out omits `storage`.
   */
  readonly storage?: DeviceProviderStorage | undefined;
}

/** Context passed to a device provider's storage hooks in the worker process. */
export interface DeviceStorageContext {
  /** Platform the leased device runs. */
  readonly platform: MobilePlatform;
  /** Bundle id (iOS) or package name (Android) of the target app. */
  readonly appId: string;
  readonly runId: string;
  readonly targetName: string;
  /** The run's environment, as the worker received it. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Remaining budget in milliseconds for this storage operation. */
  readonly timeoutMs: number;
  /** Aborts when the operation's budget expires or the run is interrupted. */
  readonly signal: AbortSignal;
  /**
   * Call before mutating app or device storage (or once `get` preflight passes)
   * so the engine marks the device dirty and invokes `clear()` before reusing it.
   */
  readonly onMutate?: (() => void) | undefined;
}

/**
 * Optional storage hooks on a `DeviceProvider`: reads, replaces, and clears
 * an app's persisted storage on a leased device, in the worker process that
 * drives the lease. Mirrors `EngineStorage` (`get`, `set`) plus `clear` for
 * device reuse across handles.
 *
 * - `set` must replace the app's persisted storage wholesale (never merge).
 * - Treat `EngineStorageData` as credentials: never log, cache unencrypted on
 *   disk, or echo storage bytes in error messages or diagnostics.
 * - Like `record`, these hooks must not rely on in-memory state `acquire` kept
 *   in the runner process.
 */
export interface DeviceProviderStorage {
  /** Reads the app's persisted storage on `lease`. */
  get(lease: DeviceLease, context: DeviceStorageContext): Promise<EngineStorageData>;
  /** Replaces the app's whole persisted storage on `lease` with what `get` returned. Never a merge. */
  set(lease: DeviceLease, storage: EngineStorageData, context: DeviceStorageContext): Promise<void>;
  /** Clears the app's persisted storage on `lease` so later handles start clean. */
  clear(lease: DeviceLease, context: DeviceStorageContext): Promise<void>;
}

/** A provider whose service records the devices it leases. */
export type RecordingDeviceProvider = DeviceProvider & Required<Pick<DeviceProvider, 'record'>>;

/** A provider whose service supports persisted storage read, replace, and cleanup on its leased devices. */
export type StorageDeviceProvider = DeviceProvider & { readonly storage: DeviceProviderStorage };

/** Narrows an intended provider, or names what it is missing. */
export function asDeviceProvider(device: unknown): DeviceProvider {
  const candidate = (device ?? {}) as Partial<Record<keyof DeviceProvider, unknown>>;
  if (typeof candidate.name !== 'string' || candidate.name.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: a `device` provider needs a non-empty `name`');
  }
  for (const member of ['acquire', 'release'] as const) {
    if (typeof candidate[member] !== 'function') {
      throw new ConfigurationError('INVALID_CONFIG', `mobile: device provider "${candidate.name}" must implement ${member}()`);
    }
  }
  if (candidate.record !== undefined && typeof candidate.record !== 'function') {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: device provider "${candidate.name}" has a record that is not a function`);
  }
  if (candidate.storage !== undefined) {
    if (typeof candidate.storage !== 'object' || candidate.storage === null) {
      throw new ConfigurationError('INVALID_CONFIG', `mobile: device provider "${candidate.name}" has a storage that is not an object`);
    }
    const storage = candidate.storage as Partial<Record<keyof DeviceProviderStorage, unknown>>;
    for (const member of ['get', 'set', 'clear'] as const) {
      if (typeof storage[member] !== 'function') {
        throw new ConfigurationError(
          'INVALID_CONFIG',
          `mobile: device provider "${candidate.name}" storage must implement ${member}()`,
        );
      }
    }
  }
  return device as DeviceProvider;
}

/**
 * The lease a worker's binding stands for, as it traveled from the runner:
 * its id and the fields `DeviceLease` declares, never anything else the
 * provider kept on the object `acquire` returned. `undefined` for a binding
 * no provider leased.
 */
export function travelledLease(binding: SlotBinding | undefined): DeviceLease | undefined {
  if (binding?.leaseId === undefined) return undefined;
  const { leaseId, device, deviceId, daemon, client, installedApp } = binding;
  return obj({ id: leaseId, device, deviceId, daemon, client, installedApp });
}

/**
 * Starts the provider's recording of a leased device for one attempt. A
 * failure is named after the provider and the lease, and one met once the
 * signal aborted is a cancellation. A recording without a `startedAt` and a
 * `stop()` is refused: the engine trusts nothing it did not write.
 */
export async function recordLease(provider: RecordingDeviceProvider, lease: DeviceLease, context: ProviderRecordContext): Promise<ProviderRecording> {
  const failure = (detail: string, cause?: unknown) =>
    new EngineError('ENGINE_FAILURE', `device provider "${provider.name}" ${detail} for lease ${lease.id}`, { retryable: false, ...(cause === undefined ? {} : { cause }) });
  if (context.signal.aborted) throw cancelled(`recording from device provider "${provider.name}" cancelled`);
  let recording: unknown;
  try {
    recording = await provider.record(lease, context);
  } catch (cause) {
    if (context.signal.aborted) throw cancelled(`recording from device provider "${provider.name}" cancelled`);
    throw failure(`could not start recording: ${message(cause)}`, cause);
  }
  if (!isProviderRecording(recording)) throw failure('returned a recording without a start time and a stop()');
  return recording;
}

const KNOWN_ENGINE_ERROR_CODES: ReadonlySet<string> = new Set(ENGINE_ERROR_CODES);

/** Translates a provider state hook failure while preserving engine error codes and cancellation. */
function wrapLeaseStateError(
  provider: DeviceProvider,
  lease: DeviceLease,
  action: string,
  cause: unknown,
  signal: AbortSignal,
): EngineError {
  if (signal.aborted) return cancelled(`${action} from device provider "${provider.name}" cancelled`);
  const candidateCode =
    cause instanceof Error && cause.name === 'EngineError' ? (cause as { code?: unknown }).code : undefined;
  const code: EngineErrorCode =
    typeof candidateCode === 'string' && KNOWN_ENGINE_ERROR_CODES.has(candidateCode)
      ? (candidateCode as EngineErrorCode)
      : 'ENGINE_FAILURE';
  return new EngineError(code, `device provider "${provider.name}" ${action} failed for lease ${lease.id}`, {
    retryable: false,
    cause,
  });
}

/** An ISO-8601 date and time with a zone, matching `@e2e-dev/core`'s `EngineStorageData.expiresAt`. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** Validates an `EngineStorageData` returned by a device provider before handing it to the harness. */
function validateProviderState(provider: DeviceProvider, lease: DeviceLease, value: unknown): EngineStorageData {
  const invalid = (detail: string): EngineError =>
    new EngineError('ENGINE_FAILURE', `device provider "${provider.name}" returned an invalid session state for lease ${lease.id}: ${detail}`, {
      retryable: false,
    });
  if (typeof value !== 'object' || value === null) {
    throw invalid('must return { data, expiresAt? }');
  }
  const { data, expiresAt } = value as Partial<Record<keyof EngineStorageData, unknown>>;
  if (!(data instanceof Blob)) {
    throw invalid(`data: expected Blob, received ${data === null ? 'null' : typeof data}`);
  }
  if (expiresAt !== undefined && (typeof expiresAt !== 'string' || !ISO_TIME.test(expiresAt) || Number.isNaN(Date.parse(expiresAt)))) {
    throw invalid('expiresAt must be a valid ISO-8601 timestamp');
  }
  return expiresAt === undefined ? { data } : { data, expiresAt };
}

/** Reads persisted storage from a storage-capable device provider for one leased device. */
export async function getLeaseStorage(
  provider: StorageDeviceProvider,
  lease: DeviceLease,
  context: DeviceStorageContext,
): Promise<EngineStorageData> {
  if (context.signal.aborted) throw cancelled(`storage read from device provider "${provider.name}" cancelled`);
  let captured: unknown;
  try {
    captured = await provider.storage.get(lease, context);
  } catch (cause) {
    throw wrapLeaseStateError(provider, lease, 'storage read', cause, context.signal);
  }
  return validateProviderState(provider, lease, captured);
}

/** Replaces persisted storage on a leased device through its storage-capable device provider. */
export async function setLeaseStorage(
  provider: StorageDeviceProvider,
  lease: DeviceLease,
  storage: EngineStorageData,
  context: DeviceStorageContext,
): Promise<void> {
  if (context.signal.aborted) throw cancelled(`storage restore from device provider "${provider.name}" cancelled`);
  try {
    await provider.storage.set(lease, storage, context);
  } catch (cause) {
    throw wrapLeaseStateError(provider, lease, 'storage restore', cause, context.signal);
  }
}

/** Clears dirty persisted storage on a leased device through its storage-capable device provider. */
export async function clearLeaseStorage(
  provider: StorageDeviceProvider,
  lease: DeviceLease,
  context: DeviceStorageContext,
): Promise<void> {
  if (context.signal.aborted) throw cancelled(`storage cleanup from device provider "${provider.name}" cancelled`);
  try {
    await provider.storage.clear(lease, context);
  } catch (cause) {
    throw wrapLeaseStateError(provider, lease, 'storage cleanup', cause, context.signal);
  }
}

let resolvedAgentDeviceVersion: string | undefined;

/** The installed agent-device version, resolved when a provider first needs it. */
function agentDeviceVersion(): string {
  return resolvedAgentDeviceVersion ??= installedPackage(import.meta.resolve('agent-device')).version;
}

/** An object with a lease id: something the provider granted and `release` is owed, whatever the field check makes of it. */
function isGrantedLease(value: unknown): value is Pick<DeviceLease, 'id'> {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string';
}

/** A granted lease checked field by field: the engine trusts nothing it did not write. */
function isDeviceLease(lease: Pick<DeviceLease, 'id'>): lease is DeviceLease {
  // `leaseId` and `session` are the engine's own fields on a binding; a provider may keep fields of those names on its
  // lease, and the binding built from it never copies them.
  const declared: unknown = { ...lease, leaseId: undefined, session: undefined };
  return isSlotBinding(declared) && (declared.daemon !== undefined || declared.client !== undefined);
}

const REJECTED_LEASE = 'returned a lease without an id and a daemon baseUrl or JSON client configuration (no `session` or daemon keys)';

/** Runs every task, then reports the first failure: nothing is skipped because a sibling failed. */
async function allOrFirstFailure<T>(tasks: readonly (() => Promise<T>)[], describe: string): Promise<T[]> {
  // `async` so a task that throws before its first await is a rejection like any other, not an escape.
  const settled = await Promise.allSettled(tasks.map(async (task) => task()));
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed !== undefined) {
    // A provider's configuration error (a missing key, an unknown device) stays one, so the run exits with its code.
    // `isE2EError`, not `instanceof`: a provider package with its own copy of `@e2e-dev/core` throws another class.
    if (isE2EError(failed.reason) && failed.reason.category === 'configuration') {
      throw new ConfigurationError(failed.reason.code, `${describe}: ${failed.reason.message}`, { cause: failed.reason });
    }
    throw new EngineError('ENGINE_FAILURE', `${describe}: ${message(failed.reason)}`, { retryable: false, cause: failed.reason });
  }
  return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
}

/**
 * Devices a provider leases, one per slot, all at once: hosted sessions start
 * in parallel and are billed from the moment they do, so nothing waits on a
 * sibling. Every lease granted is held for `finish` before the outcome is
 * known, so a slot that fails to lease fails the run and the others are
 * still released, each one whatever happened to the rest.
 */
export class LeasedDevices implements DeviceSource {
  /** The provider when its service records the devices it leases; `undefined` leaves video to agent-device. */
  readonly recorder: RecordingDeviceProvider | undefined;
  /** The provider when its service supports persisted storage read, replace, and cleanup on its leased devices. */
  readonly storageProvider: StorageDeviceProvider | undefined;

  constructor(
    private readonly provider: DeviceProvider,
    private readonly options: Pick<MobileOptions, 'platform'>,
  ) {
    this.recorder = provider.record === undefined ? undefined : (provider as RecordingDeviceProvider);
    this.storageProvider = provider.storage === undefined ? undefined : (provider as StorageDeviceProvider);
  }

  /**
   * Leases one device per slot. The leases granted are held by `run`, filled
   * as each `acquire` settles (a lease the engine then rejects among them),
   * never by this source: one engine shared by two hosts prepares twice, and
   * each run releases only its own.
   */
  async bind(info: PoolPrepareInfo, run: PreparedRunLedger): Promise<readonly SlotBinding[]> {
    const { provider } = this;
    const { platform } = this.options;
    const app = info.app.bundleId;
    const appPath = info.app.appPath === undefined ? undefined : path.resolve(info.projectRoot, info.app.appPath);
    const held: DeviceLease[] = [];
    run.onFinish((finish) => this.release(held, finish));
    info.log(`leasing ${info.slots} ${platform} device(s) from ${provider.name}`);
    const leases = await allOrFirstFailure(
      Array.from({ length: info.slots }, (_, slot) => async () => {
        const lease: unknown = await provider.acquire({
          platform,
          runId: info.runId,
          targetName: info.targetName,
          slot,
          slots: info.slots,
          agentDeviceVersion: agentDeviceVersion(),
          app,
          appPath,
          projectRoot: info.projectRoot,
          env: info.env,
          signal: info.signal,
          log: (line) => info.log(`${provider.name} (${slot + 1} of ${info.slots}): ${line}`),
        });
        if (!isGrantedLease(lease)) throw new Error(REJECTED_LEASE);
        // Held before it is checked: the provider bills for what it granted,
        // and `release` is owed this same object however the check goes.
        held.push(lease);
        if (!isDeviceLease(lease)) throw new Error(REJECTED_LEASE);
        if (lease.installedApp !== undefined && appPath === undefined) {
          throw new Error('reported an installed app for a request without `appPath`');
        }
        // The pool opens this on the device in `prepare`; agent-device would open a link as a URL.
        if (lease.installedApp !== undefined && isLink(lease.installedApp)) {
          throw new Error('reported an installed app that is a link, not a bundle id or package');
        }
        info.log(`${provider.name}: leased ${lease.id}${lease.device === undefined ? '' : ` (${lease.device})`}`);
        return lease;
      }),
      `device provider "${provider.name}" could not lease a device`,
    );
    return leases.map((lease) =>
      obj({ leaseId: lease.id, device: lease.device, deviceId: lease.deviceId, daemon: lease.daemon, client: lease.client, installedApp: lease.installedApp }),
    );
  }

  /** Releases one run's leases, each whatever happened to the rest. */
  private async release(held: DeviceLease[], info: PoolFinishInfo): Promise<void> {
    const { provider } = this;
    const leases = held.splice(0);
    if (leases.length === 0) return;
    const context = { runId: info.runId, targetName: info.targetName, env: info.env, signal: info.signal, timeoutMs: info.timeoutMs, log: (line: string) => info.log(`${provider.name}: ${line}`) };
    await allOrFirstFailure(
      leases.map((lease) => () => provider.release(lease, context)),
      `device provider "${provider.name}" could not release a device`,
    );
    info.log(`${provider.name}: released ${leases.length} device(s)`);
  }
}
