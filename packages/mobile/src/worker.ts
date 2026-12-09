/**
 * One worker's scope on a mobile target (`start`): the device `prepare`
 * handed it, driven by one surface that stays warm across the worker's
 * handles, so `open()` costs no more than a launch-free handle switch. A
 * second handle open at once (`context.create()`) takes another free device
 * from the pool, under a session and claim of its own, and gives both back
 * when it closes.
 */

import { EngineError, type EngineDisposeOptions, type EngineOpenOptions, type EngineStartOptions, type EngineWorker } from '@e2e-dev/core/engine';
import { mobileApp, type MobileApp } from './app.ts';
import { deviceLockKey, type MobileWorkerData } from './bindings.ts';
import type { ClientFactory, MobileOptions, MobilePlatform } from './options.ts';
import type { DevicePool, DrivenDevices } from './pool.ts';
import { releaseDevice } from './session-lock.ts';
import { AgentDeviceSurface, type SurfaceSettings } from './surface.ts';

/** What every worker of one `mobile()` engine shares: its options, client factory, pool, and the surfaces with a handle open. */
export interface MobileRuntime<Platform extends MobilePlatform = MobilePlatform> {
  readonly options: MobileOptions<Platform>;
  readonly createClient: ClientFactory;
  readonly pool: DevicePool;
  readonly settings: SurfaceSettings;
  /** The surfaces with a handle open in this process, which `@e2e-dev/mobile/tools` acts on. */
  readonly open: Set<AgentDeviceSurface>;
}

/**
 * One open handle: an app on one device, as `worker.open()` returns it. Its
 * first disposal revokes the surface and every later one shares that
 * disposal: the worker's own surface outlives the handle and carries the
 * next one, so a stale handle must never reach it again.
 */
export class MobileHandle {
  #surface: AgentDeviceSurface | undefined;
  #disposal: Promise<void> | undefined;

  constructor(
    surface: AgentDeviceSurface,
    private readonly closing: (signal: AbortSignal) => Promise<void>,
  ) {
    this.#surface = surface;
  }

  /** The device session the handle drives, until the handle is disposed. */
  get surface(): AgentDeviceSurface {
    if (this.#surface === undefined) throw new EngineError('INVALID_STATE', 'this mobile handle was disposed', { retryable: false });
    return this.#surface;
  }

  /** The surface while the handle is open, else undefined: for a step label, which must not throw. */
  get current(): AgentDeviceSurface | undefined {
    return this.#surface;
  }

  dispose({ signal }: EngineDisposeOptions): Promise<void> {
    if (this.#disposal === undefined) {
      this.#surface = undefined;
      this.#disposal = this.closing(signal);
    }
    return this.#disposal;
  }
}

/**
 * Starts one worker: its own device from `prepare`, or, without one, a free
 * device the pool claims for it. A start that fails gives back what it took.
 */
export async function startWorker(runtime: MobileRuntime, options: EngineStartOptions<MobileWorkerData>): Promise<EngineWorker<MobileHandle>> {
  const app = mobileApp(options.app.declared);
  const { signal, onNotice, projectRoot } = options;
  const own = options.worker ?? (await unpreparedDevice(runtime, signal, onNotice));
  const primary = new AgentDeviceSurface(runtime.options, runtime.createClient, runtime.pool, runtime.settings);
  try {
    await primary.start({ app, projectRoot, worker: own, ownsLock: options.worker === undefined, signal });
  } catch (cause) {
    await primary.dispose({ signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    throw cause;
  }
  return new MobileWorkerScope(runtime, primary, own, app, projectRoot, onNotice);
}

/**
 * The device a worker without `prepare`'s data drives: the first free one
 * the pool may drive, claimed for this worker. A provider leases only in
 * `prepare`, so a leased pool without one has nothing to drive.
 */
async function unpreparedDevice(runtime: MobileRuntime, signal: AbortSignal, onNotice: (line: string) => void): Promise<MobileWorkerData> {
  const acquired = await runtime.pool.acquire({ devices: new Set(), sessions: new Set() }, signal, onNotice, true);
  if (acquired === undefined) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `no free ${runtime.options.platform} device for this worker: every device the target may drive is held by another session, or a device provider leases only when the run prepares the target`,
      { retryable: false },
    );
  }
  return { binding: acquired.binding, session: acquired.session, lock: acquired.lock, runId: 'unprepared', targetName: 'unprepared' };
}

export class MobileWorkerScope implements EngineWorker<MobileHandle> {
  /** Whether the worker's own surface carries a handle, set before its open settles so two opens never share it. */
  private primaryTaken = false;
  /** Surfaces on further devices, one per handle opened beside the first. */
  private readonly extra = new Set<AgentDeviceSurface>();
  /** Surfaces on further devices still starting: `driven` counts them, and `openAnother` gives them back itself if the worker is disposed meanwhile. */
  private readonly starting = new Set<AgentDeviceSurface>();
  /** Set by `dispose`: an open still in flight gives back what it took instead of returning a handle. */
  private disposed = false;

  constructor(
    private readonly runtime: MobileRuntime,
    /** The surface on the worker's own device, which its first handle drives. */
    readonly primary: AgentDeviceSurface,
    private readonly own: MobileWorkerData,
    private readonly app: MobileApp,
    private readonly projectRoot: string,
    private readonly onNotice: (line: string) => void,
  ) {}

  async open(options: EngineOpenOptions): Promise<MobileHandle> {
    if (this.disposed) throw disposedWorker();
    if (!this.primaryTaken) {
      this.primaryTaken = true;
      try {
        await this.primary.open(options);
      } catch (cause) {
        this.primaryTaken = false;
        throw cause;
      }
      this.runtime.open.add(this.primary);
      return new MobileHandle(this.primary, async (signal) => {
        this.runtime.open.delete(this.primary);
        try {
          await this.primary.close(signal);
        } finally {
          this.primaryTaken = false;
        }
      });
    }
    return this.openAnother(options);
  }

  /**
   * A handle on another device, for a context opened beside the first: a
   * free device the pool may drive, booted under a session and claim of its
   * own. `UNSUPPORTED_CAPABILITY` when there is none: a leased pool, or
   * every device held.
   */
  private async openAnother(options: EngineOpenOptions): Promise<MobileHandle> {
    const acquired = await this.runtime.pool.acquire(this.driven(), options.signal, this.onNotice);
    if (acquired === undefined) {
      throw new EngineError(
        'UNSUPPORTED_CAPABILITY',
        `another context needs another ${this.runtime.options.platform} device, and none the target may drive is free: boot another simulator or emulator, or list one more in the target's \`device\` option`,
        { retryable: false },
      );
    }
    if (this.disposed) {
      releaseDevice(deviceLockKey(acquired.binding, acquired.session), acquired.lock);
      throw disposedWorker();
    }
    const surface = new AgentDeviceSurface(this.runtime.options, this.runtime.createClient, this.runtime.pool, this.runtime.settings);
    this.starting.add(surface);
    const worker: MobileWorkerData = { ...acquired, runId: this.own.runId, targetName: this.own.targetName };
    try {
      await surface.start({ app: this.app, projectRoot: this.projectRoot, worker, ownsLock: true, signal: options.signal });
      await surface.open(options);
      if (this.disposed) throw disposedWorker();
    } catch (cause) {
      await surface.dispose({ signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      throw cause;
    } finally {
      this.starting.delete(surface);
    }
    this.extra.add(surface);
    this.runtime.open.add(surface);
    return new MobileHandle(surface, async (signal) => {
      this.runtime.open.delete(surface);
      this.extra.delete(surface);
      try {
        await surface.close(signal);
      } finally {
        await surface.dispose({ signal });
      }
    });
  }

  /**
   * Every device and session this worker drives: its own and each extra
   * surface's, by the binding it was handed and the id its boot reported, so
   * `acquire` never hands a second context a device the first one is on.
   */
  private driven(): DrivenDevices {
    const devices = new Set<string>([deviceLockKey(this.own.binding, this.own.session)]);
    const sessions = new Set<string>([this.own.session]);
    for (const surface of [this.primary, ...this.starting, ...this.extra]) {
      const drives = surface.drives;
      if (drives === undefined) continue;
      for (const device of drives.devices) devices.add(device);
      sessions.add(drives.session);
    }
    return { devices, sessions };
  }

  /** Ends every device this worker drove; `reuseSignal` keeps a leased session open for the replacement worker. */
  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    const extra = [...this.extra];
    this.extra.clear();
    for (const surface of [this.primary, ...extra]) this.runtime.open.delete(surface);
    await Promise.all([
      ...extra.map((surface) => surface.dispose({ signal: options.signal, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) }).catch(() => undefined)),
      this.primary.dispose(options),
    ]);
  }
}

function disposedWorker(): EngineError {
  return new EngineError('INVALID_STATE', 'this mobile worker was disposed while a context opened on it', { retryable: false });
}
