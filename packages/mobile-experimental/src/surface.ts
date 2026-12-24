import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { LaunchArguments } from '@e2e-dev/core';
import {
  ConfigurationError,
  Deadline,
  EngineError,
  isTimeoutReason,
  OperationQueue,
  raceAbort,
  SCROLL_STEP,
  TestError,
  waitDeadline,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineEvent,
  type EngineLaunchOptions,
  type EngineObserveOptions,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type EngineStorageData,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type ObservationPixels,
  type PointerAction,
  type ScrollEdge,
  type SemanticNode,
  type VideoSegment,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import { DEFAULT_LONG_PRESS_MS, MAX_TAP_COUNT, pointerInteraction } from './actions.ts';
import type { MobileAppDeclaration } from './app.ts';
import { deviceLabel, isApksimId, pinnedApp, type MobileResource, type SlotBinding } from './bindings.ts';
import { closeDevice, OPEN_DEVICE_MS, openDevice, type DeviceAccess } from './connection.ts';
import type { DriverCall, OpenMobileDriver } from './driver.ts';
import {
  afterCover,
  answered,
  appNotInstalled,
  cancelled,
  covered as coveredRefusal,
  densityUnknown,
  DriverCallError,
  driverFailure,
  isAppNotOpen,
  isAppNotInstalled,
  isCoveredRefusal,
  isDensityUnknown,
  isUnreadableScreen,
  message,
  runCommand,
  staleOr,
  translateError,
} from './errors.ts';
import { deletesFromNode, describeField, keyboardShownIn, sendSoftKey, softKey, typesIntoNode, type SoftKey } from './keyboard.ts';
import { launchArgumentList, launchArgumentsForOpen, type ResolvedLaunchArguments } from './launch-arguments.ts';
import { assertAppId, linkLabel } from './links.ts';
import { requireLocale } from './locale.ts';
import { resolveExpression } from './locate.ts';
import { mayTakeText, ROOT_ID, screenRoot, screenTitle, scrollBoxAt, scrollBoxOf, withEmptyState, type ProjectedNode } from './nodes.ts';
import { obj } from './objects.ts';
import type { DevicePermission, LaunchPermissions, MobileOptions } from './options.ts';
import { assertPermission, assertPermissions } from './permissions.ts';
import { maskPng, type PointScale } from './png.ts';
import { travelledLease, type StorageDeviceProvider } from './provider.ts';
import {
  aboveKeyboard,
  bindNode,
  findTapped,
  focusAfterTap,
  readScreen,
  refind,
  sameInputPolicy,
  samePlace,
  secureBounds,
  standsAlone,
  stageChange,
  type Aim,
  type Capture,
  type NodeBinding,
  type Screen,
  type ScreenRead,
  type Stage,
  type StageChange,
  wasOn,
} from './screen.ts';
import { clipTo, dragToEdge, EDGE_DIRECTION, regionSignature, showsEdge } from './scroll-to.ts';
import { createLocalStorageBackend, type StateCommandRunner } from './state/index.ts';
import { createLeaseStorageBackend, isValidAppId, MobileStateLifecycle, receiptDirectory, type StorageBackend } from './state/lifecycle.ts';
import {
  boundedCall,
  centringDrags,
  contains,
  dragWithin,
  InputBudget,
  invalidState,
  notActionable,
  sameRect,
  screenLocation,
  sleep,
  swipeDrags,
  unsupported,
  type Drag,
  type Operation,
} from './support.ts';
import { DEFAULT_TRANSITION_MS, surfaceSettings, type SurfaceSettings } from './surface-settings.ts';
import { AttemptVideos, leaseRecorder, VideoRecorder } from './video.ts';
import type { AppOpenParams, Envelope, FillParams, ForegroundAppInfo, Permission, PermissionState, Rect } from './wire.ts';

/** How `app.install()` puts a build on the device. */
export interface InstallAppOptions {
  /**
   * Bundle id or package of the build. `reinstall` removes that app before
   * installing. Defaults to the pinned app.
   */
  readonly app?: string;
  /** Remove the installed app first so the build starts with no data. */
  readonly reinstall?: boolean;
}

/** What an install put on the device. */
export interface InstalledApp {
  /** The bundle id or package to open the app by. */
  readonly app: string;
  readonly bundleId?: string;
}

const UNINSTALLED_BUILD = "the build the engine's `app.appPath` names installed first with `app.install()`";

export interface AppLaunchOptions {
  readonly app?: string;
  readonly restart?: boolean | undefined;
  readonly launchArguments?: LaunchArguments | undefined;
  readonly permissions?: LaunchPermissions | undefined;
}

type StartAppOptions = Pick<AppLaunchOptions, 'launchArguments' | 'permissions'> & { readonly relaunch?: boolean };

const IOS_DIGIT_DELAY_MS = 80;

const FOCUS_WAIT_MS = 2_000;

const SAME_SCREEN_READ_MS = 100;

const STEADY_MS = 2_000;

const POLL_MS = 100;

const STEADY_REST_MS = 500;

const COVER_READ_MAX_AGE_MS = 1_000;

const CHECKED_POLL_MS = 100;
const CHECKED_MARGIN_MS = 50;

const CAPTURE_REUSE_MS = 500;

interface RestTiming {
  readonly control: number;
  readonly launch: number;
  readonly inPlace: number;
  readonly afterInPlace: number;
  readonly still: number;
  readonly screen: number;
  readonly scroll: number;
  readonly gesture: number;
  readonly edge: number;
  readonly afterChange: number;
  readonly pollMs: number;
}

const REST_TIMING: Readonly<Record<MobileOptions['platform'], RestTiming>> = {
  ios: { control: 150, launch: 100, inPlace: 100, afterInPlace: 0, still: 300, screen: 500, scroll: 100, gesture: 50, edge: 100, afterChange: 650, pollMs: POLL_MS },
  android: { control: 150, launch: 100, inPlace: 100, afterInPlace: 50, still: 300, screen: 150, scroll: 100, gesture: 50, edge: 300, afterChange: 300, pollMs: 50 },
};

interface RestCondition {
  readonly quietMs: number;
  readonly notBefore: number;
}

const PRESENTING_POLL_MS = 50;

const PUSH_MS = 800;
const PUSH_POLL_MS = 30;

const SETTLE_CAP_MS = 3_000;

const DRAG_HOLD_MS = 600;
const DRAG_MS = 500;

interface EdgeDrag {
  readonly durationMs: number;
  readonly gapMs: number;
}

const SLOW_EDGE_DRAG: EdgeDrag = { durationMs: 300, gapMs: 0 };

const EDGE_DRAG: Readonly<Record<MobileOptions['platform'], EdgeDrag>> = {
  ios: { durationMs: 60, gapMs: 150 },
  android: { durationMs: 32, gapMs: 0 },
};

const MAX_LOCATED_REFS = 2048;

const LAUNCH_READ_RETRY_MS = 200;

const LAUNCH_READ_RETRY_CAP_MS = 10_000;

const KEYBOARD_SETTLE_BACKOFF_MS = [0, 250, 500, 1_000] as const;

const RESTORE_MS = 30_000;

type PickNode = (index: readonly ProjectedNode[]) => ProjectedNode | undefined;

interface OpenHandle {
  readonly traced: boolean;
  readonly onEvent: ((event: EngineEvent) => void) | undefined;
  readonly onTiming: EngineLaunchOptions['onTiming'];
  readonly videos: AttemptVideos;
  readonly launched: Map<string, string>;
  pinnedId: string | undefined;
  session: { readonly id: string | undefined } | undefined;
}

function coverMoved(entry: NodeBinding): EngineError {
  return new EngineError('NODE_STALE', `node ${entry.id} changed while the action waited for its cover to go; re-resolve`, { retryable: true });
}

function untilAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return raceAbort(promise, signal, 'cleanup').then(() => undefined, () => undefined);
}

function tellHarness(call: () => void): void {
  try {
    call();
  } catch {
  }
}

interface BoundDevice {
  readonly session: string;
  readonly deviceId: string;
  readonly deviceName: string;
}

interface SurfaceStart {
  readonly app: MobileAppDeclaration;
  readonly projectRoot: string;
  readonly resource: MobileResource;
  readonly signal: AbortSignal;
}

type Run<T> = (driver: OpenMobileDriver, call: DriverCall) => Promise<Envelope<T>>;

export class NativeMobileSurface {
  readonly options: MobileOptions;
  private driver: OpenMobileDriver | undefined;
  private handle: OpenHandle | undefined;
  private readonly appOperations = new OperationQueue();
  private device: SlotBinding | undefined;
  private generation = new Map<string, NodeBinding>();
  private readonly located = new Map<string, NodeBinding>();
  private idCounter = 0;
  private appIdentity: string | undefined;
  private launching = false;
  private launchRestUntil: number | undefined;
  private installedApp: string | undefined;
  private app: MobileAppDeclaration = {};
  private projectRoot = process.cwd();
  private where: string | undefined;
  private bound: BoundDevice | undefined;
  private localeToRestore: { readonly locale: string | null } | undefined;
  private readonly localeChanges = new Set<Promise<unknown>>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly videos = new VideoRecorder({
    start: (file, operation) => this.command('start video recording', (driver, call) => driver.startVideo({ path: file, showTouches: this.settings.showTouches }, call), operation),
    stop: (operation) => this.command('stop video recording', (driver, call) => driver.stopVideo(call), operation),
  });
  private readonly stateLifecycle = new MobileStateLifecycle(
    (pending) => this.track(pending),
    (signal) => this.settleInflight(signal),
    (signal, label, run) => this.lifecycle(signal, () => run(this.requireStateAppId(label))),
    (closedApp) => {
      if (closedApp !== undefined) return this.forgetApp(closedApp, true);
      this.launching = false;
      this.screenReplaced();
    },
  );

  private lastActionAt = 0;
  private actions = 0;
  private lastGestureAt = 0;
  private gestureAction: number | undefined;
  private screenBeforeAction: Screen | undefined;
  private latestScreen: Screen | undefined;
  private screenReadAction: number | undefined;
  private unchangedScreen: { readonly screen: Screen; readonly at: number } | undefined;
  private rest: { readonly action: number; readonly quietSince: number; read?: ScreenRead } | undefined;
  private layoutChangedAt: number | undefined;
  private stageBefore: Stage | undefined;
  private replaced: StageChange = 'unknown';
  private launchAction: number | undefined;

  constructor(
    private readonly access: DeviceAccess,
    private readonly settings: SurfaceSettings = surfaceSettings(access.options),
    private readonly stateRunner?: StateCommandRunner,
  ) {
    this.options = access.options;
  }

  get supportsStorage(): boolean {
    return this.stateLifecycle.hasBackend;
  }

  get pinnedApp(): string | undefined {
    return pinnedApp(this.app, this.installedApp);
  }

  get appPath(): string | undefined {
    return this.app.appPath;
  }

  get linkBase(): string | undefined {
    return this.app.linkBase;
  }

  get boundDevice(): BoundDevice {
    if (this.bound === undefined) throw invalidState('the mobile engine is not started');
    return this.bound;
  }

  get drives(): readonly string[] {
    return [this.device?.deviceId, this.bound?.deviceId].filter((id) => id !== undefined);
  }

  requireDriver(): OpenMobileDriver {
    if (this.driver === undefined) throw invalidState('the mobile engine is not started');
    return this.driver;
  }

  async command<T>(label: string, run: Run<T>, operation: Operation): Promise<T> {
    const driver = this.requireDriver();
    return runCommand(label, () => this.track(run(driver, boundedCall(operation)).then(answered)), operation.signal, this.where);
  }

  screenCommand<T>(label: string, run: Run<T>, operation: Operation): Promise<T> {
    return this.changingScreen(() => this.command(label, run, operation));
  }

  pressOnDevice(label: string, run: Run<null>, operation: Operation): Promise<null> {
    const budget = this.inputBudget(label, operation);
    return this.changingScreen(() => this.input(label, operation, (driver) => budget.send((call) => run(driver, call))));
  }

  private async changingScreen<T>(work: () => Promise<T>): Promise<T> {
    const before = this.latestScreen;
    this.unchangedScreen = undefined;
    try {
      const result = await work();
      this.markAction(before);
      return result;
    } catch (cause) {
      if (driverFailure(cause)?.delivered !== false) this.markAction(before);
      throw cause;
    }
  }

  private input<T>(label: string, operation: Operation, work: (driver: OpenMobileDriver) => Promise<T>): Promise<T> {
    const driver = this.requireDriver();
    return runCommand(label, () => work(driver), operation.signal, this.where);
  }

  inputBudget(label: string, operation: Operation): InputBudget {
    return new InputBudget(label, operation.timeoutMs, (pending, kind) => {
      if (kind !== 'read') {
        void this.timed(kind, pending);
        this.unchangedScreen = undefined;
      }
      return this.track(pending);
    }, operation.signal);
  }

  private timed<T>(
    phase: 'launch' | 'snapshot' | 'wait.transition' | 'wait.stability' | 'relocate' | 'input' | 'swipe',
    pending: Promise<T>,
  ): Promise<T> {
    const report = this.handle?.onTiming;
    if (report === undefined) return pending;
    const start = Date.now();
    const finish = () => tellHarness(() => report(`mobile.${phase}`, Date.now() - start));
    void pending.then(finish, finish);
    return pending;
  }

  private track<T>(pending: Promise<T>): Promise<T> {
    this.inflight.add(pending);
    const settled = (): void => {
      this.inflight.delete(pending);
    };
    pending.then(settled, settled);
    return pending;
  }

  private async settleInflight(signal: AbortSignal): Promise<void> {
    while (this.inflight.size > 0) {
      await raceAbort(Promise.allSettled(this.inflight), signal, 'settling in-flight device commands');
    }
  }

  whenSettled(done: () => void): void {
    if (this.inflight.size === 0) {
      done();
      return;
    }
    void Promise.allSettled(this.inflight).then(() => this.whenSettled(done));
  }

  async start({ app, projectRoot, resource, signal }: SurfaceStart): Promise<void> {
    const { binding, session } = resource;
    const { platform } = this.options;
    this.projectRoot = projectRoot;
    this.app = app;
    this.device = binding;
    const label = deviceLabel(binding);
    this.where = `session ${session}${label === undefined ? '' : ` on ${label}`}`;
    const driver = await openDevice(this.access, binding, { signal, timeoutMs: OPEN_DEVICE_MS });
    this.driver = driver;
    this.videos.attach(leaseRecorder(this.access, resource));
    const { id, name } = driver.session.device;
    const leased = binding.leaseId !== undefined;
    this.stateLifecycle.attach(this.storageBackend(resource, driver), {
      slot: {
        directory: resource.receiptDir ?? receiptDirectory(),
        session: leased ? session : `${platform}:${id}`,
        leaseId: binding.leaseId,
      },
    });
    await this.stateLifecycle.drainAndScrub({ signal });
    this.bound = { session, deviceId: (leased ? binding.deviceId : undefined) ?? id, deviceName: (leased ? binding.device : undefined) ?? name };
    this.installedApp = binding.installedApp;
  }

  private storageBackend({ binding, runId, targetName }: MobileResource, driver: OpenMobileDriver): StorageBackend | undefined {
    const { platform } = this.options;
    const { provider } = this.access;
    const lease = travelledLease(binding);
    if (lease !== undefined) {
      if (provider?.storage === undefined) return undefined;
      return createLeaseStorageBackend({ provider: provider as StorageDeviceProvider, lease, platform, runId, targetName, env: process.env });
    }
    const { id, kind } = driver.session.device;
    const host = this.stateRunner?.hostPlatform ?? process.platform;
    if (isApksimId(id) || (platform === 'ios' && (host !== 'darwin' || kind === 'device'))) return undefined;
    return createLocalStorageBackend({
      platform,
      deviceId: id,
      deviceKind: kind,
      hasAppPath: this.app.appPath !== undefined,
      onAppStopped: (appId) => this.forgetApp(appId, true),
      env: process.env,
      runner: this.stateRunner,
    });
  }

  async open(options: EngineLaunchOptions): Promise<void> {
    if (this.handle !== undefined) throw invalidState('a handle is already open on this mobile session');
    const { signal } = options;
    await this.settleInflight(signal);
    await this.restoreLocale(signal);
    if (this.videos.active && !(await this.videos.settle({ signal, timeoutMs: RESTORE_MS }))) await this.reopen(signal);
    await this.stateLifecycle.drainAndScrub(options);
    this.handle = {
      traced: options.traced === true,
      onEvent: options.onEvent,
      onTiming: options.onTiming,
      videos: new AttemptVideos(options.id ?? randomUUID()),
      launched: new Map(),
      pinnedId: undefined,
      session: undefined,
    };
    this.forgetNodes();
  }

  private async reopen(signal: AbortSignal): Promise<void> {
    await closeDevice(this.requireDriver()).catch(() => undefined);
    this.driver = await openDevice(this.access, this.device ?? {}, { signal, timeoutMs: OPEN_DEVICE_MS });
    this.videos.forget();
    this.screenReplaced();
  }

  private forgetNodes(): void {
    this.generation = new Map();
    this.located.clear();
    this.unchangedScreen = undefined;
  }

  async close(options: Pick<EngineDisposeOptions, 'signal' | 'timeoutMs'>): Promise<void> {
    const { signal } = options;
    const videos = this.handle?.videos;
    this.handle = undefined;
    this.forgetNodes();
    if (this.videos.active) {
      await this.settleInflight(signal).catch(() => undefined);
      await this.videos.abandon({ signal, timeoutMs: options.timeoutMs ?? RESTORE_MS });
    }
    if (videos !== undefined) await untilAborted(videos.discard(), signal);
    let localeFailure: { readonly cause: unknown } | undefined;
    try {
      await this.restoreLocale(signal);
    } catch (cause) {
      localeFailure = { cause };
    }
    await this.stateLifecycle.drainAndScrub(options);
    if (localeFailure !== undefined) throw localeFailure.cause;
  }

  async setLocale(locale: unknown, operation: Operation): Promise<void> {
    const tag = requireLocale(locale);
    await this.screenCommand('context.setLocale', (driver, call) => {
      const change = driver.setLocale(tag, call).then((result) => {
        if (result.ok) this.localeToRestore ??= { locale: result.value.previous };
        return result;
      });
      this.localeChanges.add(change);
      const settled = (): void => {
        this.localeChanges.delete(change);
      };
      change.then(settled, settled);
      return change;
    }, operation);
  }

  private async restoreLocale(signal: AbortSignal): Promise<void> {
    if (this.localeChanges.size > 0) {
      await raceAbort(Promise.allSettled(this.localeChanges), signal, 'settling a device locale change');
    }
    const restore = this.localeToRestore;
    if (restore === undefined || this.driver === undefined) return;
    await this.command('restore the device locale', (driver, call) => driver.setLocale(restore.locale, call), { signal, timeoutMs: RESTORE_MS });
    if (this.localeToRestore === restore) this.localeToRestore = undefined;
  }

  info(): Readonly<Record<string, string>> {
    const device = this.bound?.deviceName ?? deviceLabel(this.device);
    return { platform: this.options.platform, ...(device === undefined ? {} : { device }) };
  }

  private requireApp(): void {
    if (this.handle?.session === undefined) throw invalidState('the app is not open; call app.open() or screen.navigate() first');
  }

  private openHandle(what: string): OpenHandle {
    if (this.handle === undefined) throw invalidState(`${what} outside an open handle`);
    return this.handle;
  }

  async startVideo(operation: EngineCall): Promise<void> {
    await this.videos.start(this.openHandle('startVideo').videos, operation);
  }

  async stopVideo(operation: EngineCall): Promise<readonly VideoSegment[]> {
    this.openHandle('stopVideo');
    return this.videos.stop(operation);
  }

  async dispose({ signal, timeoutMs }: EngineDisposeOptions): Promise<void> {
    const videos = this.handle?.videos;
    this.handle = undefined;
    const within = (ms: number): AbortSignal => (timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(ms)]));
    const whole = within(timeoutMs ?? RESTORE_MS);
    const half = timeoutMs === undefined ? RESTORE_MS : Math.max(0, Math.floor(timeoutMs / 2));
    const failures: unknown[] = [];
    const attempt = async (work: () => Promise<unknown>): Promise<void> => {
      try {
        await work();
      } catch (cause) {
        failures.push(cause);
      }
    };
    const { driver } = this;
    if (this.localeToRestore !== undefined || this.localeChanges.size > 0) await attempt(() => this.restoreLocale(within(half)));
    if (this.bound !== undefined && this.stateLifecycle.needsCleanup) await attempt(() => this.stateLifecycle.drainAndScrub({ signal, timeoutMs }));
    if (driver !== undefined && this.videos.active) await this.videos.abandon({ signal: within(half), timeoutMs: half });
    this.driver = undefined;
    this.bound = undefined;
    this.device = undefined;
    this.stateLifecycle.detach();
    this.forgetNodes();
    this.appIdentity = undefined;
    this.installedApp = undefined;
    this.localeToRestore = undefined;
    await untilAborted(Promise.all([videos?.discard(), driver === undefined ? undefined : closeDevice(driver).catch(() => undefined)]), whole);
    if (failures.length > 0) throw failures[0];
  }

  openApp(app: string, options: StartAppOptions, operation: Operation): Promise<void> {
    return this.lifecycle(operation.signal, async () => {
      await this.startApp(app, options, operation);
      await this.ensureReadable(app, { signal: operation.signal, timeoutMs: LAUNCH_READ_RETRY_CAP_MS });
    });
  }

  private async lifecycle<T>(signal: AbortSignal, work: () => Promise<T>, beforeOpen = false): Promise<T> {
    const handle = beforeOpen ? this.handle : this.openHandle('app operation');
    return this.appOperations.run(async () => {
      this.requireHandle(handle);
      return work();
    }, signal);
  }

  private requireHandle(handle: OpenHandle | undefined): void {
    if (this.handle !== handle) throw invalidState('the handle has closed');
  }

  private async appCommand<T>(label: string, run: Run<T>, operation: Operation): Promise<T> {
    operation.signal.throwIfAborted();
    const { handle } = this;
    const driver = this.requireDriver();
    const result = await runCommand(label, () => this.track(run(driver, boundedCall(operation)).then(answered)), new AbortController().signal, this.where);
    this.requireHandle(handle);
    return result;
  }

  private async findApp(app: string, operation: Operation): Promise<string | undefined> {
    if (app.includes('.')) return app;
    const known = this.handle?.launched.get(app);
    if (known !== undefined) return known;
    const apps = await this.command('list apps', (driver, call) => driver.listApps(call), operation);
    const name = app.toLowerCase();
    return (apps.find((entry) => entry.bundleId === app || entry.name === app) ?? apps.find((entry) => entry.name?.toLowerCase() === name))?.bundleId;
  }

  private async bundleIdOf(app: string, operation: Operation, action: string): Promise<string> {
    const bundleId = await this.findApp(app, operation);
    if (bundleId !== undefined) return bundleId;
    throw appNotInstalled(new DriverCallError({ code: 'APP_NOT_INSTALLED', message: `${app} is not installed`, delivered: false, retryable: false }), app, this.where, action);
  }

  private async startApp(app: string, options: StartAppOptions, operation: Operation): Promise<void> {
    assertAppId(app);
    if (options.permissions !== undefined) assertPermissions('app.open({ permissions })', options.permissions, 'INVALID_ARGUMENT');
    const relaunch = options.relaunch === true;
    const configured = relaunch && app === this.pinnedApp;
    const launchArguments = launchArgumentsForOpen(this.options.platform, options.launchArguments) ?? (configured ? this.app.launchArguments : undefined);
    const permissions = options.permissions ?? (configured ? this.app.permissions : undefined);
    if (permissions !== undefined) await this.presetPermissions(app, permissions, operation);
    await this.timed('launch', this.launchApp(app, relaunch, launchArguments, operation));
  }

  private async launchApp(app: string, relaunch: boolean, launchArguments: ResolvedLaunchArguments | undefined, operation: Operation): Promise<void> {
    const bundleId = await this.bundleIdOf(app, operation, 'open');
    const params: AppOpenParams = { bundleId, relaunch, arguments: [...(launchArgumentList(this.options.platform, launchArguments) ?? [])], environment: {} };
    const opened = await this.appCommand(`open ${app}`, (driver, call) => driver.openApp(params, call), operation).catch((error: unknown) => {
      throw appNotInstalled(error, app, this.where);
    });
    this.launched(app, opened);
    if (relaunch) this.launchAction = this.actions;
  }

  private async ensureReadable(app: string, operation: Operation): Promise<void> {
    const label = `open ${app}`;
    const { handle } = this;
    const { signal } = operation;
    let until = waitDeadline(operation.timeoutMs);
    let last: Error | undefined;
    while (!until.expired()) {
      this.requireHandle(handle);
      if (signal.aborted) throw cancelled(`${label} cancelled`);
      try {
        await this.snapshot(signal, true, this.inputBudget(label, { signal, timeoutMs: until.remaining() }));
        return;
      } catch (cause) {
        if (signal.aborted) throw cause;
        if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') break;
        if (!isUnreadableScreen(cause) && !isAppNotOpen(cause)) throw cause;
        last = cause as Error;
        if (isAppNotOpen(cause)) until = Deadline.min(until, new Deadline(LAUNCH_READ_RETRY_CAP_MS));
        if (until.remaining() <= LAUNCH_READ_RETRY_MS) break;
        await sleep(LAUNCH_READ_RETRY_MS, signal);
      }
    }
    this.requireHandle(handle);
    if (signal.aborted) throw cancelled(`${label} cancelled`);
    const detail = last === undefined ? 'could not be read before the timeout' : `stayed unreadable: ${last.message}`;
    throw new EngineError('ENGINE_FAILURE', `${label} launched the app, but its screen ${detail}`, {
      retryable: false,
      ...(last === undefined ? {} : { cause: last }),
    });
  }

  private async presetPermissions(app: string, permissions: LaunchPermissions, operation: Operation): Promise<void> {
    if (permissions === 'all') {
      await this.permission('all', 'grant', app, operation);
      return;
    }
    const entries = Object.entries(permissions).filter(
      (entry): entry is [DevicePermission, PermissionState] => entry[1] !== undefined,
    );
    for (const [permission, state] of entries) await this.permission(permission, state, app, operation);
  }

  async setPermission(permission: DevicePermission, state: PermissionState, operation: Operation): Promise<void> {
    assertPermission('context.setPermission', permission, state, 'INVALID_ARGUMENT');
    await this.permission(permission, state, this.appArgument('context.setPermission', undefined), operation);
  }

  private async permission(permission: Permission, state: PermissionState, app: string, operation: Operation): Promise<void> {
    const label = `permission ${permission} ${state}`;
    const bundleId = await this.bundleIdOf(app, operation, `${label} for`);
    await this.command(label, (driver, call) => driver.setPermission({ bundleId, permission, state }, call), operation).catch((error: unknown) => {
      throw appNotInstalled(error, app, this.where, `${label} for`);
    });
  }

  private launched(target: string | undefined, { bundleId, name }: ForegroundAppInfo): void {
    const handle = this.openHandle('launch');
    const { launched } = handle;
    const known = target === undefined ? undefined : launched.get(target) ?? target;
    const id = bundleId === '' ? known : bundleId;
    handle.session = { id };
    if (id !== undefined && target !== undefined) {
      if (target === this.pinnedApp) handle.pinnedId = id;
      launched.set(id, id);
      launched.set(target, id);
      if (name !== undefined) launched.set(name, id);
    }
    if (id !== undefined) this.appIdentity = id;
    this.launching = true;
    this.screenReplaced();
    this.launchRestUntil = this.options.platform === 'android' ? Number.POSITIVE_INFINITY : undefined;
  }

  private screenReplaced(): void {
    this.markAction(undefined);
    this.forgetNodes();
  }

  closeApp(operation: Operation): Promise<void> {
    return this.lifecycle(operation.signal, async () => {
      const { pinnedApp: pinned, handle } = this;
      const running = pinned !== undefined && handle?.launched.has(pinned) === true ? await this.findApp(pinned, operation) : undefined;
      if (running === undefined && handle?.session === undefined) return;
      if (running !== undefined) await this.appCommand('app.close', (driver, call) => driver.closeApp(running, call), operation);
      this.forgetApp(running, true);
    });
  }

  openRequestedApp(options: AppLaunchOptions, call: Operation): Promise<void> {
    const operation = boundedCall(call);
    return this.lifecycle(operation.signal, async () => {
      const app = options.app ?? this.pinnedApp;
      if (app === undefined) throw unsupported(`app.open() needs the target's \`app.bundleId\`, or ${UNINSTALLED_BUILD}`);
      const running = this.handle?.launched.has(app) === true;
      if (running && options.restart !== true && (options.launchArguments !== undefined || options.permissions !== undefined)) {
        const hint = app === this.pinnedApp ? ' or call app.close() first' : '';
        throw new TestError('INVALID_ARGUMENT', `the app is already running; pass { restart: true }${hint}`);
      }
      await this.startApp(app, obj({ relaunch: !running || options.restart === true, launchArguments: options.launchArguments, permissions: options.permissions }), operation);
      await this.ensureReadable(app, operation);
    });
  }

  navigate(url: URL, app: string | undefined, call: Operation, input: InputBudget): Promise<void> {
    const operation = boundedCall(call);
    const timeout = new AbortController();
    return this.lifecycle(AbortSignal.any([operation.signal, timeout.signal]), async () => {
      const { handle, pinnedApp: pinned } = this;
      const target = app ?? pinned;
      if (target === undefined && this.options.platform === 'ios') {
        throw new TestError(
          'INVALID_ARGUMENT',
          "screen.navigate() needs an app on iOS: pass { app }, or pin one with the engine's app.bundleId or app.appPath; the session observes the app a link is opened into",
        );
      }
      if (target !== undefined && target === pinned && handle?.launched.has(target) !== true) await this.startApp(target, { relaunch: true }, operation);
      const bundleId = target === undefined ? undefined : await this.bundleIdOf(target, operation, 'open');
      const params: AppOpenParams = { ...(bundleId === undefined ? {} : { bundleId }), url: url.href, relaunch: false, arguments: [], environment: {} };
      const driver = this.requireDriver();
      let pending: Promise<Envelope<ForegroundAppInfo>> | undefined;
      try {
        const opened = await input.send((bounded) => (pending = driver.openApp(params, bounded)));
        this.requireHandle(handle);
        this.launched(target, opened);
      } catch (cause) {
        const failure = linkFailure(translateError(cause, 'screen.navigate', this.where), url, target, this.where);
        if (pending !== undefined && failure.code === 'ACTION_MAY_HAVE_COMMITTED') {
          timeout.abort(failure);
          const late = await pending;
          if (late.ok && this.handle === handle) this.launched(target, late.value);
        }
        throw failure;
      }
    });
  }

  installApp(appPath: string | undefined, options: InstallAppOptions, operation: Operation): Promise<InstalledApp> {
    return this.lifecycle(operation.signal, () => this.install(appPath, options, operation), true);
  }

  private async install(appPath: string | undefined, options: InstallAppOptions, operation: Operation): Promise<InstalledApp> {
    const build = appPath ?? this.app.appPath;
    if (build === undefined) throw invalidState("app.install() needs a build: pass a path, or name one with the engine's app.appPath");
    const resolved = path.resolve(this.projectRoot, build);
    const kind = this.device?.transport?.kind;
    const mayBeRemote = (kind === 'webdriver' || kind === 'custom') && path.isAbsolute(build);
    if (appPath !== undefined && (appPath.trim() === '' || (!mayBeRemote && !existsSync(resolved)))) {
      throw new TestError('INVALID_ARGUMENT', `app.install(${JSON.stringify(appPath)}): no build at ${resolved}; the path resolves against the project root`);
    }
    const reinstall = options.reinstall === true;
    const engineBuild = appPath === undefined || (this.app.appPath !== undefined && resolved === path.resolve(this.projectRoot, this.app.appPath));
    const app = options.app ?? (engineBuild ? this.app.bundleId : undefined) ?? (reinstall ? this.pinnedApp : undefined);
    if (reinstall && app === undefined) {
      throw invalidState("reinstall needs an app: pass `app`, or pin one with the engine's app.bundleId or app.appPath");
    }
    const bundleId = app === undefined || app.includes('.') || !reinstall ? app : await this.findApp(app, operation);
    const named = bundleId?.includes('.') === true ? { bundleId } : {};
    const installed = await this.appCommand(`install ${resolved}`, (driver, call) => driver.installApp({ path: resolved, reinstall, ...named }, call), operation);
    if (reinstall) {
      this.forgetApp(app);
      this.forgetApp(installed.bundleId);
    }
    if (engineBuild) {
      const pinned = this.pinnedApp;
      this.installedApp = installed.bundleId;
      if (this.handle !== undefined && this.pinnedApp !== pinned) this.handle.pinnedId = undefined;
    }
    return { app: installed.bundleId, bundleId: installed.bundleId };
  }

  private forgetApp(app: string | undefined, closed = false): void {
    const { handle } = this;
    if (handle === undefined) return;
    const { launched } = handle;
    const id = app === undefined ? undefined : launched.get(app) ?? app;
    if (closed || id === handle.session?.id) handle.session = undefined;
    if (id === handle.pinnedId) handle.pinnedId = undefined;
    this.appIdentity = undefined;
    this.launching = false;
    this.screenReplaced();
    for (const [alias, known] of launched) if (known === id) launched.delete(alias);
  }

  uninstallApp(app: string | undefined, operation: Operation): Promise<boolean> {
    return this.lifecycle(operation.signal, async () => {
      const target = this.appArgument('app.uninstall()', app);
      const bundleId = await this.findApp(target, operation);
      const removed = bundleId !== undefined && (await this.appCommand(`uninstall ${target}`, (driver, call) => driver.uninstallApp(bundleId, call), operation));
      this.forgetApp(target);
      if (bundleId !== undefined) this.forgetApp(bundleId);
      if (target === this.installedApp || bundleId === this.installedApp) this.installedApp = undefined;
      return removed;
    });
  }

  async isAppInstalled(app: string | undefined, operation: Operation): Promise<boolean> {
    const target = this.appArgument('app.isInstalled()', app);
    const apps = await this.command('list apps', (driver, call) => driver.listApps(call), operation);
    return apps.some(({ bundleId, name }) => bundleId === target || name === target);
  }

  private appArgument(method: string, app: string | undefined): string {
    const target = app ?? this.pinnedApp;
    if (target === undefined) {
      throw invalidState(`${method} needs an app: pass a bundle id or package, pin one with the engine's app.bundleId, or ${UNINSTALLED_BUILD}`);
    }
    return target;
  }

  private async snapshot(signal: AbortSignal, interactiveOnly: boolean, budget: InputBudget): Promise<Capture> {
    const { handle } = this;
    if (signal.aborted) throw cancelled('snapshot cancelled');
    const startedAt = Date.now();
    const action = this.actions;
    const raw = await this.timed('snapshot', runCommand('snapshot', () => budget.read((call) => this.requireDriver().snapshot({ interactiveOnly }, call)), signal, this.where));
    this.requireHandle(handle);
    if (this.inDp() && raw.unit === 'px') throw densityUnknown('snapshot');
    if (!(raw.viewport.width > 0) || !(raw.viewport.height > 0)) {
      throw new EngineError('ENGINE_FAILURE', 'the device reported no screen size, so nothing on it can be placed', { retryable: false });
    }
    this.launching = false;
    this.appIdentity = raw.appBundleId ?? raw.appName ?? this.appIdentity;
    const readsFocus = this.options.platform === 'ios' && !interactiveOnly;
    return {
      raw,
      startedAt,
      durationMs: Date.now() - startedAt,
      action,
      ...(readsFocus ? { focusRead: startedAt - this.lastActionAt < this.settings.transitionMs && this.rest?.action !== action ? 'transition' : 'settled' } : {}),
    };
  }

  private async readScreen(operation: Operation, input: InputBudget, interactiveOnly = false): Promise<Screen> {
    return this.project(await this.snapshot(operation.signal, interactiveOnly, input));
  }

  private shownViewport({ width, height }: ViewportSize): ViewportSize {
    return this.options.platform === 'android' ? { width: Math.round(width), height: Math.round(height) } : { width, height };
  }

  private project(capture: Capture, keyboardCheck = false): Screen {
    const screen = readScreen(capture, () => {
      this.idCounter += 1;
      return `n${this.idCounter}`;
    });
    if (this.changesLayout(screen)) this.layoutChangedAt = capture.startedAt;
    this.noteStage(screen);
    this.latestScreen = screen;
    if (!keyboardCheck) this.screenReadAction = capture.action;
    this.unchangedScreen = { screen, at: Date.now() };
    return screen;
  }

  private noteStage({ read, viewport }: Screen): void {
    if (this.replaced === 'unknown') return;
    const change = stageChange(this.stageBefore, read.stage, viewport);
    if (change !== 'nothing') this.replaced = change;
  }

  private get isPresenting(): boolean {
    const stage = this.latestScreen?.read.stage;
    if (this.replaced !== 'screen' || stage === undefined) return false;
    return stage.changing || (stage.presented && Date.now() < (this.layoutChangedAt ?? 0) + this.restTiming.afterChange);
  }

  private changesLayout(screen: Screen): boolean {
    const known = this.layoutChangedAt === undefined ? this.screenBeforeAction : this.latestScreen;
    if (known?.read.layout !== screen.read.layout) return true;
    return this.options.platform === 'android' && known.read.keyboardVisible !== screen.read.keyboardVisible;
  }

  private inDp(): boolean {
    return this.options.platform === 'android' && this.options.coordinates !== 'px';
  }

  async viewport(operation: EngineCall, budget: InputBudget): Promise<ViewportSize> {
    return this.shownViewport((await this.readScreen(operation, budget, this.settings.interactiveSnapshots)).viewport);
  }

  private describeScreen(screen: Screen): EngineSnapshot {
    const viewport = this.shownViewport(screen.viewport);
    const location = screenLocation(this.locationApp(screen), screenTitle({ ...screen, viewport }, this.options.platform));
    return {
      root: screenRoot(screen.roots, viewport),
      viewport,
      ...(screen.capture.raw.truncated ? { truncated: true } : {}),
      ...(location === undefined ? {} : { location }),
    };
  }

  async observe(operation: EngineCall, options: EngineObserveOptions | undefined, budget: InputBudget): Promise<EngineSnapshot> {
    this.requireApp();
    if (options?.pixels === true && options.fullPage === true) throw unsupported('a device observation captures the screen; there is no page beyond it to capture');
    const screen = await this.readScreen(operation, budget, this.settings.interactiveSnapshots);
    this.generation = new Map(screen.index.map((entry) => [entry.id, bindNode(entry, screen)]));
    const pixels = options?.pixels === true ? await this.capturePixels(operation, screen, options.comparable === true, budget) : undefined;
    const { state } = screen.capture.raw.keyboard;
    return {
      ...this.describeScreen(screen),
      ...(state === 'unknown' ? {} : { keyboardVisible: state === 'visible' }),
      ...(pixels?.pixels === undefined ? {} : { pixels: pixels.pixels }),
      ...(pixels === undefined ? {} : { maskedRegionCount: pixels.masked }),
    };
  }

  async locate(expression: LocatorExpression, operation: EngineCall, budget: InputBudget): Promise<readonly SemanticNode[]> {
    this.requireApp();
    const startedMs = Date.now();
    let screen: Screen;
    try {
      screen = await this.readScreen(operation, budget);
      while (this.isPushedAway(expression, screen, budget)) {
        await sleep(PUSH_POLL_MS, operation.signal);
        screen = await this.readScreen(operation, budget);
      }
    } catch (cause) {
      const arriving = isUnreadableScreen(cause) || (this.launching && isAppNotOpen(cause));
      if (operation.signal.aborted || !arriving || budget.remainingMs() < Date.now() - startedMs) throw cause;
      return [];
    }
    const { handle } = this;
    const onEvent = handle?.traced === true ? handle.onEvent : undefined;
    if (onEvent !== undefined) tellHarness(() => onEvent({ type: 'snapshot', snapshot: this.describeScreen(screen) }));
    const matches = resolveExpression(expression, screen.index, this.options.platform);
    for (const entry of matches) this.located.set(entry.id, bindNode(entry, screen, expression));
    for (const oldest of this.located.keys()) {
      if (this.located.size <= MAX_LOCATED_REFS) break;
      this.located.delete(oldest);
    }
    return matches.map((entry) => withEmptyState(entry.node));
  }

  private isPushedAway(expression: LocatorExpression, { index, read }: Screen, budget: InputBudget): boolean {
    const before = this.screenBeforeAction;
    if (before === undefined || !this.seesFrames || this.replaced !== 'screen' || read.stage?.changing !== true) return false;
    if (Date.now() - this.lastActionAt >= PUSH_MS || budget.remainingMs() < PUSH_POLL_MS + 2 * read.durationMs) return false;
    return resolveExpression(expression, index, this.options.platform).some((entry) => wasOn(entry, before));
  }

  private locationApp({ capture: { raw } }: Screen): string | undefined {
    const foreground = raw.appBundleId ?? raw.appName ?? this.appIdentity;
    const pinned = this.pinnedApp;
    if (foreground === undefined || pinned === undefined) return foreground;
    const canonical = (app: string): string => this.handle?.launched.get(app) ?? app;
    const pinnedId = this.handle?.pinnedId ?? canonical(pinned);
    const isPinned = raw.appBundleId === undefined ? canonical(foreground) === pinnedId : raw.appBundleId === pinnedId;
    return isPinned ? 'app' : foreground;
  }

  async viewportIntersection(ref: NodeRef): Promise<ViewportIntersection> {
    this.requireApp();
    const { node: { rect }, viewport } = this.resolveRef(ref);
    if (rect === undefined) throw unsupported(`node ${ref.id} has no bounds on the screen, so whether it is in the viewport is unknown`);
    const width = Math.min(rect.x + rect.width, viewport.width) - Math.max(rect.x, 0);
    const height = Math.min(rect.y + rect.height, viewport.height) - Math.max(rect.y, 0);
    return { intersects: width > 0 && height > 0 };
  }

  private resolveRef(ref: NodeRef): NodeBinding {
    const entry = this.located.get(ref.id) ?? this.generation.get(ref.id);
    if (entry === undefined) {
      throw new EngineError('NODE_STALE', `node ${ref.id} is not part of the newest observation`, { retryable: true });
    }
    return entry;
  }

  private rebind(entry: NodeBinding, found: ProjectedNode, screen: Screen): NodeBinding {
    return bindNode(found, screen, entry.locatedBy);
  }

  private current(entry: NodeBinding): NodeBinding {
    const latest = this.latestScreen;
    if (latest === undefined || entry.read === latest.read) return entry;
    const found = samePlace(entry, latest.index);
    if (found === undefined) {
      throw new EngineError('NODE_STALE', `node ${entry.id} changed since it was located; re-resolve`, { retryable: true });
    }
    return this.rebind(entry, found, latest);
  }

  private onlyMatch(locatedBy: LocatorExpression, original: NodeBinding, index: readonly ProjectedNode[], keyed: boolean): ProjectedNode {
    const matches = resolveExpression(locatedBy, index, this.options.platform);
    const [found] = matches;
    if (matches.length !== 1 || found === undefined) throw coverMoved(original);
    if (keyed && !typesIntoNode({ node: found.node, takesText: mayTakeText(found.node) })) {
      throw notActionable(`node ${original.id} stopped taking keys while it waited for its cover to go, so the key would reach whichever field has focus; nothing was sent`);
    }
    if (found.node.role !== original.node.role) throw coverMoved(original);
    return found;
  }

  private dropTarget(ref: NodeRef, retrying: boolean): NodeBinding {
    const entry = this.resolveRef(ref);
    if (!retrying) return this.current(entry);
    const latest = this.latestScreen;
    if (latest === undefined || entry.locatedBy === undefined) throw coverMoved(entry);
    return this.rebind(entry, this.onlyMatch(entry.locatedBy, entry, latest.index, false), latest);
  }

  private retriesCover(cause: unknown, operation: EngineCall, input: InputBudget, nextTryMs: number): boolean {
    if (operation.origin !== 'test' || !isCoveredRefusal(cause) || input.hasSent) return false;
    return input.remainingMs() > this.pollMs + nextTryMs;
  }

  private async waitOutTransition(operation: EngineCall, budget: InputBudget, interval = this.settings.transitionMs, rest?: RestCondition): Promise<void> {
    await raceAbort(async () => {
      const remaining = interval - (Date.now() - this.lastActionAt);
      if (remaining <= 0) return;
      this.unchangedScreen = undefined;
      const available = budget.remainingMs();
      const waitMs = Math.min(remaining, available);
      if (waitMs > 0) {
        const endsAt = Date.now() + waitMs;
        const wait = async (): Promise<boolean> => {
          if (rest !== undefined && this.seesFrames && rest.notBefore < endsAt) {
            const early = rest.notBefore - Date.now();
            if (early > 0) await sleep(early, operation.signal);
            if (await this.cameToRest(rest.quietMs, endsAt - Date.now(), budget)) return true;
          }
          const left = endsAt - Date.now();
          if (left > 0) await sleep(left, operation.signal);
          return false;
        };
        if (await this.timed('wait.transition', wait())) return;
      }
      if (available < remaining) {
        throw new EngineError('OPERATION_TIMEOUT', 'transition could not finish within the action budget', { retryable: false });
      }
    }, operation.signal, 'transition wait');
  }

  private get seesFrames(): boolean {
    const kind = this.driver?.session.device.kind;
    return kind === 'simulator' || kind === 'emulator';
  }

  private get restTiming(): RestTiming {
    return REST_TIMING[this.options.platform];
  }

  private get pollMs(): number {
    return this.seesFrames ? this.restTiming.pollMs : POLL_MS;
  }

  private async cameToRest(quietMs: number, limitMs: number, budget: InputBudget): Promise<boolean> {
    if (!this.seesFrames || limitMs <= quietMs) return false;
    const { actions: action } = this;
    const { settled } = await budget.read((call) => this.requireDriver().settle({ quietMs, timeoutMs: Math.floor(limitMs) }, call)).catch(() => ({ settled: false }));
    if (settled) this.rest = { action, quietSince: Date.now() - quietMs };
    return settled;
  }

  private restAfterChange(): RestCondition {
    const { control, launch, inPlace, afterInPlace, afterChange } = this.restTiming;
    if (this.launchAction === this.actions) return { quietMs: launch, notBefore: 0 };
    if (this.replaced !== 'unknown') return { quietMs: inPlace, notBefore: this.isPresenting ? Date.now() + PRESENTING_POLL_MS : (this.layoutChangedAt ?? 0) + afterInPlace };
    return { quietMs: control, notBefore: this.layoutChangedAt === undefined ? 0 : this.layoutChangedAt + afterChange };
  }

  private restBeforeScreenAction(action: LocatorAction): RestCondition {
    const { gesture, scroll, still, screen, afterChange } = this.restTiming;
    if (action.kind === 'swipe' && action.continuation) return { quietMs: gesture, notBefore: 0 };
    if (action.kind === 'swipe' && this.gestureAction === this.actions) return { quietMs: scroll, notBefore: 0 };
    const latest = this.latestScreen?.read;
    if (this.replaced !== 'unknown' && latest !== undefined && !this.isPresenting && this.readsLastAction(latest)) return { quietMs: still, notBefore: 0 };
    const changedBy = Math.max(this.layoutChangedAt ?? 0, this.lastActionAt + SAME_SCREEN_READ_MS);
    return { quietMs: screen, notBefore: changedBy + afterChange };
  }

  private readsLastAction(read: ScreenRead): boolean {
    return read.action === this.actions && read.startedAt - this.lastActionAt >= SAME_SCREEN_READ_MS;
  }

  private lateDialogWait(entry: NodeBinding): number {
    const dropsTouches = this.options.platform === 'ios' && this.seesFrames && this.settings.transitionMs > 0;
    if (!dropsTouches || !entry.inDialog || this.layoutChangedAt === undefined) return 0;
    const takesTouchesAt = this.layoutChangedAt + this.restTiming.afterChange;
    return Date.now() < takesTouchesAt ? takesTouchesAt - this.lastActionAt : 0;
  }

  private transitionWait(entry: NodeBinding): number {
    const { transitionMs } = this.settings;
    if (this.rest?.read === entry.read) return 0;
    if (Date.now() - this.lastActionAt >= transitionMs) return this.lateDialogWait(entry);
    const before = this.screenBeforeAction;
    if (before === undefined) return transitionMs;
    if (!this.readsLastAction(entry.read)) return Math.min(SAME_SCREEN_READ_MS, transitionMs);
    const unchanged =
      before.read.complete &&
      entry.read.complete &&
      before.read.keyboardVisible === entry.read.keyboardVisible &&
      before.read.layout === entry.read.layout &&
      samePlace(entry, before.index) !== undefined;
    return unchanged ? 0 : transitionMs;
  }

  private async pan(drags: readonly Drag[], durationMs: number, input: InputBudget, signal: AbortSignal): Promise<void> {
    const driver = this.requireDriver();
    const needed = drags.length * durationMs;
    const remaining = input.remainingMs();
    if (needed >= remaining) {
      const short = new EngineError('OPERATION_TIMEOUT', `the swipe's drags take ${needed} ms, but only ${Math.max(0, Math.floor(remaining))} ms of its timeout remain`, { retryable: false });
      throw new EngineError('OPERATION_TIMEOUT', `${short.message}. Nothing was sent.`, { retryable: false, cause: short });
    }
    for (const { x, y, dx, dy } of drags) {
      if (signal.aborted) throw cancelled('swipe cancelled');
      await input.swipe((call) => driver.swipe({ from: { x, y }, to: { x: x + dx, y: y + dy }, durationMs }, call), durationMs);
    }
  }

  private async settleScreen(input: InputBudget, signal: AbortSignal): Promise<void> {
    const quietMs = this.settings.settleQuietMs;
    const timeoutMs = Math.floor(Math.min(SETTLE_CAP_MS, input.remainingMs()));
    if (quietMs === undefined || timeoutMs <= 0 || signal.aborted) return;
    const driver = this.requireDriver();
    try {
      await input.read((call) => driver.settle({ quietMs, timeoutMs }, call));
    } catch (cause) {
      if (driverFailure(cause)?.code === 'UNSUPPORTED_CAPABILITY') await sleep(Math.min(quietMs, timeoutMs), signal);
    }
  }

  private noteGesture(operation: EngineCall): void {
    if (operation.origin !== 'test') return;
    this.lastGestureAt = Date.now();
    this.gestureAction = this.actions + 1;
  }

  private async settled(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input: boolean,
    read: boolean,
    pick?: PickNode,
    swipesOn = false,
  ): Promise<NodeBinding> {
    let current = entry;
    let fresh = !read;
    for (;;) {
      const wait = this.transitionWait(current);
      if (wait === 0 && fresh) return current;
      const rest = swipesOn ? { quietMs: this.restTiming.scroll, notBefore: 0 } : this.restAfterChange();
      await this.waitOutTransition(operation, budget, wait, wait < this.settings.transitionMs ? undefined : rest);
      current = await this.relocated(current, operation, budget, input, pick);
      fresh = true;
    }
  }

  private async steadied(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input: boolean,
    deadline: number,
    pick?: PickNode,
  ): Promise<NodeBinding> {
    let current = entry;
    if (this.rest?.read === entry.read) return entry;
    if (this.seesFrames && deadline > Date.now()) {
      const limitMs = Math.min(STEADY_REST_MS, deadline - Date.now(), budget.remainingMs());
      if (await this.timed('wait.stability', this.cameToRest(this.restTiming.control, limitMs, budget))) return this.relocated(entry, operation, budget, input, pick);
    }
    for (;;) {
      const startsAt = Date.now() + this.pollMs;
      if (startsAt >= deadline) return current;
      if (startsAt + current.read.durationMs >= Date.now() + budget.remainingMs()) {
        throw new EngineError('OPERATION_TIMEOUT', 'the action budget cannot fit the check that the screen stopped moving', { retryable: false });
      }
      await this.timed('wait.stability', sleep(this.pollMs, operation.signal));
      if (operation.signal.aborted) throw cancelled('stability wait cancelled');
      const next = await this.relocated(current, operation, budget, input, pick);
      const steady =
        current.read.complete &&
        next.read.complete &&
        next.read.layout === current.read.layout &&
        sameRect(current.node.rect, next.node.rect);
      current = next;
      if (steady) return current;
    }
  }

  private relocated(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input = false,
    pick: PickNode = (index) => refind(entry, index),
  ): Promise<NodeBinding> {
    return this.timed('relocate', (async () => {
      const { rest } = this;
      const before = this.latestScreen?.read.stage;
      const screen = await this.readScreen(operation, budget);
      if (rest?.action === this.actions && rest.read === undefined) {
        const { stage, startedAt } = screen.read;
        const changed = this.layoutChangedAt === startedAt;
        if (changed || this.isPresenting) this.rest = undefined;
        else rest.read = screen.read;
        if (changed && stage?.views !== undefined && stage.windows === before?.windows) this.layoutChangedAt = rest.quietSince;
      }
      const found = pick(screen.index);
      if (input && (!screen.read.complete || found === undefined || !sameInputPolicy(entry.node, found.node))) {
        throw new EngineError('NODE_STALE', `input node ${entry.id} changed before mutation; observe and authorize it again`, { retryable: true });
      }
      if (found === undefined) {
        throw new EngineError('NODE_STALE', `node ${entry.id} changed during transition; re-resolve`, { retryable: true });
      }
      return this.rebind(entry, found, screen);
    })());
  }

  private async reachable(entry: NodeBinding, control: boolean, operation: EngineCall, input: InputBudget, how: { readonly filling: boolean; readonly reread: boolean }): Promise<Aim> {
    const aimed = (binding: NodeBinding): Aim => {
      const aim = control ? binding.controlAim : binding.aim;
      if (aim === undefined) throw notActionable(`node ${entry.id} has no bounds on the screen to act on; nothing was sent`);
      return aim;
    };
    let aim = aimed(entry);
    const aged = operation.origin === 'agent' && Date.now() - entry.read.startedAt > COVER_READ_MAX_AGE_MS;
    if (how.reread && (aim.blocked !== undefined || aged)) {
      try {
        aim = aimed(await this.relocated(entry, operation, input, how.filling));
      } catch (cause) {
        const gone = cause instanceof EngineError && cause.code === 'NODE_STALE';
        if (!gone || how.filling || aim.blocked !== undefined) throw cause;
      }
    }
    if (aim.blocked === 'off screen') throw notActionable(`node ${entry.id} is off screen; scroll it into view first. Nothing was sent.`);
    if (aim.blocked === 'under the keyboard') throw coveredRefusal(`node ${entry.id} is under the soft keyboard; dismiss it first with screen.keyboard.dismiss(). Nothing was sent.`);
    if (aim.blocked === 'covered') throw coveredRefusal(`node ${entry.id} is covered where a tap would land, or scrolled out of view. Nothing was sent.`);
    return aim;
  }

  private markAction(before: Screen | undefined): void {
    this.screenBeforeAction = before !== undefined && this.readsLastAction(before.read) ? before : undefined;
    this.stageBefore = this.screenBeforeAction?.read.stage;
    this.replaced = this.stageBefore === undefined || this.stageBefore.changing ? 'unknown' : 'nothing';
    this.actions += 1;
    this.lastActionAt = Date.now();
    this.rest = undefined;
    this.layoutChangedAt = undefined;
    this.unchangedScreen = undefined;
    this.launchRestUntil = undefined;
  }

  private fieldFocus(field: NodeBinding): 'pending' | 'confirmed' | undefined {
    const screen = this.unchangedScreen?.screen;
    const { role, states } = field.node;
    if (screen?.capture.focusRead === undefined || !screen.read.complete || field.aim === undefined || role !== 'textbox') return undefined;
    if (states?.disabled || states?.hidden || states?.secure || states?.readonly) return undefined;
    const { index } = screen;
    if (!index.some((entry) => entry.id === field.id)) return undefined;
    if (index.some((entry) => entry.id !== field.id && entry.node.states?.focused)) return undefined;
    if (screen.capture.focusRead === 'transition') return 'pending';
    return states?.focused ? 'confirmed' : undefined;
  }

  private async aimed(
    entry: NodeBinding,
    kind: LocatorAction['kind'],
    operation: EngineCall,
    input: InputBudget,
    refuseFill: (binding: NodeBinding) => EngineError,
  ): Promise<{ readonly target: NodeBinding; readonly steadyUntil: number }> {
    const deterministic = operation.origin === 'test';
    const filling = kind === 'fill' || kind === 'clear';
    const reads = filling || kind === 'swipe';
    let target = kind === 'dragTo' ? this.current(entry) : entry;
    if (deterministic && kind === 'focus' && this.fieldFocus(target) === 'pending') {
      await this.waitOutTransition(operation, input, undefined, this.restAfterChange());
      throw new EngineError('NODE_STALE', `recheck focus on node ${target.id} after the transition`, { retryable: true });
    }
    const swipesOn = kind === 'swipe' && this.gestureAction === this.actions;
    if (deterministic) target = await this.settled(target, operation, input, filling, reads, undefined, swipesOn);
    else if (reads) target = await this.relocated(target, operation, input, filling);
    if (filling && !target.takesText) throw refuseFill(target);
    if (!deterministic) return { target, steadyUntil: 0 };
    if (this.launchRestUntil !== undefined && !filling) this.launchRestUntil = Math.min(this.launchRestUntil, Date.now() + STEADY_MS);
    const afterGesture = this.lastGestureAt === 0 ? 0 : this.lastGestureAt + STEADY_MS;
    const deadline = Math.max(afterGesture, filling ? 0 : this.launchRestUntil ?? 0);
    if (deadline > Date.now()) {
      target = await this.settled(await this.steadied(target, operation, input, filling, deadline), operation, input, filling, false);
      if (filling && !target.takesText) throw refuseFill(target);
    }
    this.lastGestureAt = 0;
    return { target, steadyUntil: deadline };
  }

  private async performOnScreen(action: LocatorAction, operation: EngineCall, input: InputBudget): Promise<void> {
    if (action.kind !== 'swipe' && action.kind !== 'scrollTo') {
      throw notActionable(`the screen root takes swipe and scrollTo only, not ${action.kind}; act on a node`);
    }
    const deterministic = operation.origin === 'test';
    if (deterministic) {
      const { transitionMs } = this.settings;
      const continues = action.kind === 'swipe' && action.continuation === true;
      const interval = continues ? Math.min(transitionMs, DEFAULT_TRANSITION_MS) : transitionMs;
      await this.waitOutTransition(operation, input, interval, this.restBeforeScreenAction(action));
    }
    if (action.kind === 'scrollTo') {
      const before = this.latestScreen;
      try {
        await raceAbort(() => this.track(this.scrollToEdge(undefined, action.edge, operation, input)), operation.signal, 'perform scrollTo');
      } catch (cause) {
        throw staleOr(cause, 'perform scrollTo', this.where);
      }
      this.markAction(before);
      return;
    }
    const screen = await this.fullScreen(operation, input);
    const bounds = { x: 0, y: 0, ...screen.viewport };
    const container = scrollBoxAt(screen.index, { x: bounds.width / 2, y: bounds.height / 2 }, action.direction);
    const region = this.scrollRegion(container ?? bounds, screen.viewport, screen.read, 'the screen');
    try {
      await this.input('swipe', operation, async () => {
        await this.pan(swipeDrags(region, action.direction, action.distance), action.durationMs, input, operation.signal);
        if (!deterministic) await this.settleScreen(input, operation.signal);
      });
    } finally {
      if (input.hasSent) {
        this.noteGesture(operation);
        this.markAction(screen);
      }
    }
  }

  async perform(ref: NodeRef, action: LocatorAction, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    if (ref.id === ROOT_ID) return this.performOnScreen(action, operation, input);
    const entry = this.resolveRef(ref);
    const { signal } = operation;
    const deterministic = operation.origin === 'test';
    const filling = action.kind === 'fill' || action.kind === 'clear';
    const refuseFill = (binding: NodeBinding): EngineError =>
      unsupported(`only editable fields take ${action.kind}; node ${binding.id} is ${binding.node.role ?? 'unknown'}`);
    if (filling && !entry.takesText) throw refuseFill(entry);
    if (action.kind === 'multiTap' && action.count > MAX_TAP_COUNT) {
      throw unsupported(`a device surface taps at most ${MAX_TAP_COUNT} times in a row; got a count of ${action.count}`);
    }
    const label = `perform ${action.kind}`;
    const driver = this.requireDriver();
    if ((action.kind === 'check' || action.kind === 'uncheck') && entry.node.states?.checked === (action.kind === 'check')) return;
    let before = this.latestScreen;
    let covered: { readonly cause: unknown; readonly locatedBy: LocatorExpression } | undefined;
    let tryStartedAt = 0;
    let steadyUntil = 0;
    const reach = async (target: NodeBinding, control = false): Promise<Pick<Aim, 'point' | 'target'>> => {
      const { point, target: node } = await this.reachable(target, control, operation, input, { filling, reread: covered === undefined && !(deterministic && entry.locatedBy !== undefined) });
      before = this.latestScreen;
      return { point, target: node };
    };
    const retarget = async (locatedBy: LocatorExpression): Promise<NodeBinding> => {
      const pick = (index: readonly ProjectedNode[]): ProjectedNode => this.onlyMatch(locatedBy, entry, index, action.kind === 'press');
      let target = await this.relocated(entry, operation, input, filling, pick);
      const waitingFrom = Date.now();
      try {
        target = await this.settled(target, operation, input, filling, false, pick);
        if (steadyUntil > Date.now()) {
          target = await this.settled(await this.steadied(target, operation, input, filling, steadyUntil, pick), operation, input, filling, false, pick);
        }
      } finally {
        tryStartedAt += Date.now() - waitingFrom;
      }
      if (filling && !target.takesText) throw refuseFill(target);
      return target;
    };
    const run = async (): Promise<unknown> => {
      let target: NodeBinding;
      if (covered === undefined) {
        ({ target, steadyUntil } = await this.aimed(entry, action.kind, operation, input, refuseFill));
        tryStartedAt = Date.now() - target.read.durationMs;
      } else {
        target = await retarget(covered.locatedBy);
      }
      before = this.latestScreen;
      switch (action.kind) {
        case 'tap': {
          const aim = await reach(target, true);
          return input.send((call) => driver.tap(aim, call));
        }
        case 'focus': {
          if (target.node.role !== 'textbox') throw unsupported(`only editable fields take focus; node ${target.id} is ${target.node.role ?? 'unknown'}`);
          if (deterministic && this.fieldFocus(target) === 'confirmed') return undefined;
          const aim = await reach(target);
          return input.send((call) => driver.tap(aim, call));
        }
        case 'doubleTap':
        case 'multiTap': {
          const count = action.kind === 'multiTap' ? action.count : 2;
          const aim = await reach(target);
          return input.send((call) => driver.multiTap({ ...aim, count }, call));
        }
        case 'longPress': {
          const durationMs = action.durationMs ?? DEFAULT_LONG_PRESS_MS;
          const aim = await reach(target);
          return input.send((call) => driver.longPress({ ...aim, durationMs }, call), durationMs);
        }
        case 'hover': {
          const { aim } = target;
          if (aim === undefined) throw notActionable(`node ${target.id} has no bounds to hover over`);
          return input.send((call) => driver.hover(aim.point, call));
        }
        case 'fill':
        case 'clear': {
          const text = action.kind === 'fill' ? action.value : '';
          const sensitive = target.node.states?.secure === true || (action.kind === 'fill' && action.sensitive === true);
          const paced = this.options.platform === 'ios' && !sensitive && /^\d{2,}$/.test(text);
          const aim = await reach(target);
          const params: FillParams = { ...aim, text, sensitive, ...(paced ? { keyDelayMs: IOS_DIGIT_DELAY_MS } : {}) };
          // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- `driver.fill` types into a field, it is no array
          return input.send((call) => driver.fill(params, call), paced ? (text.length - 1) * IOS_DIGIT_DELAY_MS : 0);
        }
        case 'check':
        case 'uncheck': {
          const wanted = action.kind === 'check';
          const checked = target.node.states?.checked;
          if (checked === undefined) throw unsupported(`the device does not say whether node ${target.id} is checked; tap it instead`);
          if (checked === wanted) return undefined;
          if (!wanted && target.node.role === 'radio') {
            throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
          }
          const aim = await reach(target, true);
          const pressed = this.latestScreen;
          await input.send((call) => driver.tap(aim, call));
          if (!deterministic) await this.settleScreen(input, signal);
          this.markAction(before);
          return this.confirmChecked(target, wanted, pressed, operation, input);
        }
        case 'press':
          return this.pressKey(target, action.key, operation, input, () => reach(target));
        case 'swipe': {
          const { rect } = target.node;
          if (rect === undefined) throw notActionable(`node ${target.id} has no bounds to swipe within`);
          const region = this.scrollRegion(rect, target.viewport, target.read, `node ${target.id}`);
          await this.pan(swipeDrags(region, action.direction, action.distance), action.durationMs, input, signal);
          this.noteGesture(operation);
          return undefined;
        }
        case 'scrollIntoView':
          return this.centre(target, operation, input);
        case 'scrollTo':
          return this.scrollToEdge(target, action.edge, operation, input, deterministic && Date.now() - this.lastActionAt < this.settings.transitionMs);
        case 'dragTo': {
          const from = await reach(this.current(target));
          const { aim: to } = this.dropTarget(action.target, covered !== undefined);
          if (to === undefined) throw notActionable(`node ${action.target.id} has no bounds to drop on`);
          return input.send((call) => driver.drag({ from: from.point, to: to.point, target: from.target, holdMs: DRAG_HOLD_MS, durationMs: DRAG_MS }, call), DRAG_HOLD_MS + DRAG_MS);
        }
        case 'selectOption':
        case 'setInputFiles':
        case 'setInputFilePayloads':
        case 'secondaryTap':
        case 'blur':
          throw unsupported(`a device surface cannot perform "${action.kind}"`);
      }
    };
    const tries = async (): Promise<void> => {
      for (;;) {
        tryStartedAt = Date.now();
        try {
          await raceAbort(() => this.track(run()), signal, label);
          return;
        } catch (cause) {
          if (covered !== undefined && !input.hasSent && isTimeoutReason(cause)) throw covered.cause;
          const refusal = covered !== undefined && !input.hasSent && isUnreadableScreen(cause) ? covered.cause : cause;
          const { locatedBy } = entry;
          if (locatedBy === undefined || !this.retriesCover(refusal, operation, input, Date.now() - tryStartedAt)) {
            if (input.hasSent) {
              if (action.kind === 'swipe' || action.kind === 'scrollIntoView') this.noteGesture(operation);
              this.markAction(before);
            }
            if (covered === undefined || !input.hasSent) throw staleOr(refusal, label, this.where);
            throw afterCover(staleOr(input.settle(refusal), label, this.where), staleOr(covered.cause, label, this.where));
          }
          covered = { cause: refusal, locatedBy };
        }
        await sleep(this.pollMs, signal);
      }
    };
    await this.track(tries());
    if (action.kind === 'check' || action.kind === 'uncheck') return;
    if (!input.hasSent) return;
    const settles = action.kind === 'scrollIntoView' || (!deterministic && action.kind !== 'hover' && action.kind !== 'scrollTo');
    if (settles) await raceAbort(() => this.settleScreen(input, signal), signal, label);
    this.markAction(before);
  }

  private async confirmChecked(
    entry: NodeBinding,
    wanted: boolean,
    pressed: Screen | undefined,
    operation: EngineCall,
    budget: InputBudget,
  ): Promise<void> {
    const verb = wanted ? 'check' : 'uncheck';
    const unchanged = (detail = '', cause?: unknown): EngineError => {
      const error = notActionable(`${verb} tapped node ${entry.id} but its checked state did not change${detail}`);
      return cause === undefined ? error : new EngineError(error.code, error.message, { retryable: false, cause });
    };
    const unconfirmed = (cause?: unknown): EngineError =>
      new EngineError('ACTION_MAY_HAVE_COMMITTED', `${verb} tapped node ${entry.id} but no read after the tap showed its checked state; the tap may have changed it`, {
        retryable: false,
        cause,
      });
    const before = pressed?.index ?? [];
    if (!standsAlone(entry, before)) return;
    let seenUnchanged = false;
    for (;;) {
      let found: ProjectedNode | undefined;
      let truncated = false;
      let unreadable: unknown;
      try {
        const screen = await this.readScreen(operation, budget);
        truncated = !screen.read.complete;
        found = findTapped(entry, screen.index, before);
      } catch (cause) {
        if (operation.signal.aborted || (cause instanceof EngineError && cause.code === 'CANCELLED')) throw cause;
        if (!isUnreadableScreen(cause)) {
          if (!seenUnchanged) throw unconfirmed(cause);
          if (cause instanceof EngineError && (cause.code === 'ACTION_MAY_HAVE_COMMITTED' || cause.code === 'OPERATION_TIMEOUT')) {
            throw unchanged(' before the device answered the last read', cause);
          }
          throw cause;
        }
        unreadable = cause;
        truncated = true;
      }
      const remainingMs = budget.remainingMs();
      if (found === undefined && !truncated) return;
      const checked = found?.node.states?.checked;
      if (checked === wanted) return;
      if (checked !== undefined) seenUnchanged = true;
      if (remainingMs <= CHECKED_MARGIN_MS) throw seenUnchanged ? unchanged('', unreadable) : unconfirmed(unreadable);
      await sleep(Math.min(CHECKED_POLL_MS, remainingMs - CHECKED_MARGIN_MS), operation.signal);
      if (operation.signal.aborted) throw cancelled(`${verb} cancelled`);
    }
  }

  private async centre(target: NodeBinding, operation: EngineCall, input: InputBudget): Promise<void> {
    const screen = await this.fullScreen(operation, input);
    const found = refind(target, screen.index);
    if (found === undefined) throw new EngineError('NODE_STALE', `node ${target.id} is gone from the screen; re-resolve`, { retryable: true });
    const container = scrollBoxOf(found.parent);
    const { rect } = found.node;
    if (container === undefined || rect === undefined) return;
    const region = aboveKeyboard(clipTo(container, screen.viewport), screen.read);
    if (region === undefined || region.width < 1 || region.height < 1) return;
    const visible = {
      ...region,
      hiddenAbove: container.hiddenAbove || region.y > container.y + 1,
      hiddenBelow: container.hiddenBelow || region.y + region.height < container.y + container.height - 1,
    };
    const androidUnit = this.inDp() ? 'dp' : 'px';
    const drags = centringDrags(rect, visible, this.options.platform === 'ios' ? 'points' : androidUnit);
    if (drags.length === 0) return;
    await this.pan(drags, SCROLL_STEP.durationMs, input, operation.signal);
    this.noteGesture(operation);
  }

  private async scrollToEdge(entry: NodeBinding | undefined, edge: ScrollEdge, operation: EngineCall, input: InputBudget, recheck = false): Promise<void> {
    const driver = this.requireDriver();
    const first = await this.readScreen(operation, input);
    let rect: Rect | undefined = { x: 0, y: 0, ...first.viewport };
    if (entry !== undefined) {
      const found = refind(entry, first.index);
      if (found === undefined) throw new EngineError('NODE_STALE', `node ${entry.id} is gone from the screen; re-resolve`, { retryable: true });
      const { read } = first;
      const unchanged = read.complete && read.layout === entry.read.layout && read.keyboardVisible === entry.read.keyboardVisible && sameRect(found.node.rect, entry.node.rect);
      if (recheck && !unchanged) {
        throw new EngineError('NODE_STALE', 'the screen changed after the transition check; re-resolve', { retryable: true });
      }
      rect = found.node.rect;
    }
    const region = this.scrollRegion(rect, first.viewport, first.read, entry === undefined ? 'the screen' : `node ${entry.id}`);
    const signature = ({ index, read }: Screen): string | undefined => (read.complete ? regionSignature(index, region) : undefined);
    const { x, y, dx, dy } = dragWithin(region, EDGE_DIRECTION[edge], 0.5);
    const { seesFrames } = this;
    const { durationMs, gapMs } = seesFrames ? EDGE_DRAG[this.options.platform] : SLOW_EDGE_DRAG;
    const swipe = { from: { x, y }, to: { x: x + dx, y: y + dy }, durationMs };
    let shown = first;
    await dragToEdge({
      holdMs: durationMs + gapMs,
      dragLength: Math.max(Math.abs(dx), Math.abs(dy)),
      springs: this.options.platform === 'ios',
      drag: async (count) => {
        for (let sent = 0; sent < count; sent += 1) {
          if (operation.signal.aborted) throw cancelled('scrollTo cancelled');
          await input.swipe((call) => driver.swipe(swipe, call), durationMs);
          if (gapMs > 0) await sleep(gapMs, operation.signal);
        }
      },
      read: async () => {
        shown = await this.readScreen(operation, input);
        return signature(shown);
      },
      ...(seesFrames
        ? {
          frames: {
            cameToRest: (limitMs) => this.cameToRest(this.restTiming.edge, limitMs, input),
            showsEdge: () => showsEdge(shown.index, region, edge),
          },
        }
        : {}),
      remainingMs: () => input.remainingMs(),
      wait: (ms) => sleep(ms, operation.signal),
    }, signature(first));
  }

  private async fullScreen(operation: EngineCall, input: InputBudget): Promise<Screen> {
    const latest = this.settings.interactiveSnapshots ? undefined : this.unchangedScreen;
    if (latest !== undefined && Date.now() - latest.at <= CAPTURE_REUSE_MS) return latest.screen;
    return this.readScreen(operation, input);
  }

  private scrollRegion(bounds: Rect | undefined, viewport: ViewportSize, read: ScreenRead, target: string): Rect {
    const rect = bounds === undefined ? undefined : clipTo(bounds, viewport);
    if (rect === undefined || rect.width < 1 || rect.height < 1) throw notActionable(`${target} has no bounds on screen to scroll within`);
    const region = aboveKeyboard(rect, read);
    if (region === undefined) throw notActionable('the soft keyboard is up and its bounds are unknown, so a drag could land on it; dismiss it first');
    if (region.height < 1) throw notActionable(`the soft keyboard covers ${target}; dismiss it first`);
    return region;
  }

  private async pressKey(entry: NodeBinding, key: string, operation: EngineCall, input: InputBudget, reach: () => Promise<Pick<Aim, 'point' | 'target'>>): Promise<unknown> {
    const driver = this.requireDriver();
    const sent: SoftKey = softKey(key);
    const field = typesIntoNode(entry);
    const { node } = entry;
    if (sent.kind === 'delete' && (!deletesFromNode(node) || node.states?.disabled === true || node.states?.readonly === true)) {
      const instead = field && node.role === 'other' ? '; an unclassified element may hold text without being a field, so use fill() or clear() on it' : '';
      throw unsupported(`Backspace needs an enabled, editable field; node ${entry.id} is ${describeField(node)}${instead}`);
    }
    if (field && !(await this.keepsFocus(entry, operation, input))) {
      if (node.states?.disabled === true) {
        throw notActionable(`node ${entry.id} is ${describeField(node)}, which a tap does not focus, so the key would not reach it; nothing was sent. Wait until it is enabled (expect(locator).toBeEnabled()) before pressing`);
      }
      const aim = await reach();
      await input.send((call) => driver.tap(aim, call));
      if (operation.origin === 'agent') await this.settleScreen(input, operation.signal);
      await this.tookFocus(entry, operation, input, sent.kind === 'delete');
    }
    return input.send((call) => sendSoftKey(driver, sent, call));
  }

  private async keepsFocus(entry: NodeBinding, operation: EngineCall, input: InputBudget): Promise<boolean> {
    if (entry.node.states?.focused !== true) return false;
    return focusAfterTap(entry, (await this.fullScreen(operation, input)).index) === 'here';
  }

  private async tookFocus(entry: NodeBinding, operation: EngineCall, input: InputBudget, requirePositive: boolean): Promise<void> {
    const until = Date.now() + Math.min(FOCUS_WAIT_MS, input.remainingMs() / 2);
    for (;;) {
      let unreadable: unknown;
      let state: 'here' | 'elsewhere' | 'unreported' = 'unreported';
      try {
        state = focusAfterTap(entry, (await this.readScreen(operation, input)).index);
        if (state === 'here' || (!requirePositive && state === 'unreported')) return;
      } catch (cause) {
        if (!isUnreadableScreen(cause)) throw cause;
        unreadable = cause;
      }
      if (Date.now() + this.pollMs >= until) {
        if (unreadable instanceof Error) throw unreadable;
        const why = state === 'elsewhere' ? ', and another field has it' : '';
        throw notActionable(`node ${entry.id} did not take the focus after a tap${why}, so the key was not sent`);
      }
      await sleep(this.pollMs, operation.signal);
    }
  }

  async performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    const deterministic = operation.origin === 'test';
    if (deterministic && this.screenReadAction !== this.actions) await this.waitOutTransition(operation, input);
    const before = this.latestScreen;
    const label = `${action.kind} at point`;
    if (before !== undefined && this.screenReadAction === this.actions) {
      const { width, height } = this.shownViewport(before.viewport);
      const outside = [point, ...(action.kind === 'swipeTo' ? [action.target] : [])].find((at) => !contains({ x: 0, y: 0, width, height }, at));
      if (outside !== undefined) {
        throw notActionable(`${label} failed: point (${outside.x}, ${outside.y}) is outside the ${width}x${height} screen. Nothing was sent.`);
      }
    }
    await this.agentInput(label, before, operation, input, async (driver) => {
      await pointerInteraction(driver, point, action, input);
      if (action.kind === 'swipeTo') this.noteGesture(operation);
    });
  }

  private async agentInput(label: string, before: Screen | undefined, operation: EngineCall, input: InputBudget, work: (driver: OpenMobileDriver) => Promise<unknown>, settles = true): Promise<void> {
    try {
      await this.input(label, operation, async (driver) => {
        await work(driver);
        if (settles && operation.origin === 'agent') await this.settleScreen(input, operation.signal);
      });
    } finally {
      if (input.hasSent) this.markAction(before);
    }
  }

  async typeText(text: string, options: { readonly replace: boolean }, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    if (options.replace) {
      throw unsupported('the focused field cannot be cleared without a node; type into a listed field by id to replace its value');
    }
    await this.agentInput('keyboard.type', this.latestScreen, operation, input, (driver) => input.send((call) => driver.typeText({ text, sensitive: false }, call)), false);
  }

  async pressFocusedKey(key: string, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    const sent = softKey(key);
    await this.agentInput('keyboard.press', this.latestScreen, operation, input, (driver) => input.send((call) => sendSoftKey(driver, sent, call)), false);
  }

  async keyboardShown(operation: EngineCall, input: InputBudget): Promise<boolean> {
    this.requireApp();
    let captureMs = 0;
    for (const backoffMs of KEYBOARD_SETTLE_BACKOFF_MS) {
      if (backoffMs > 0) {
        if (input.remainingMs() <= backoffMs + captureMs) break;
        await sleep(backoffMs, operation.signal);
      }
      const capture = await this.snapshot(operation.signal, false, input);
      this.project(capture, true);
      this.unchangedScreen = undefined;
      captureMs = capture.durationMs;
      const shown = keyboardShownIn(capture.raw);
      if (shown !== undefined) return shown;
    }
    throw new EngineError('ENGINE_FAILURE', 'the device cannot tell whether the keyboard is shown', { retryable: false });
  }

  async dismissKeyboard(operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    await this.agentInput('keyboard.dismiss', this.latestScreen, operation, input, (driver) => input.send((call) => driver.dismissKeyboard(call)), false);
  }

  async back(operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    await this.agentInput('back', this.latestScreen, operation, input, (driver) => input.send((call) => driver.back(call)));
  }

  reset(operation: EngineCall): Promise<void> {
    return this.lifecycle(operation.signal, async () => {
      const app = this.pinnedApp;
      if (app === undefined) throw unsupported(`context.storage.clear() needs the target's \`app.bundleId\`, or ${UNINSTALLED_BUILD}`);
      const bundleId = await this.bundleIdOf(app, operation, 'clear app state of');
      await this.appCommand('clear app state', (driver, call) => driver.clearAppData(bundleId, call), operation).catch((error: unknown) => {
        throw appNotInstalled(error, app, this.where, 'clear app state of');
      });
      this.forgetApp(app, true);
      if (this.options.platform !== 'ios') return;
      try {
        await this.permission('all', 'reset', bundleId, operation);
      } catch (cause) {
        if (!(cause instanceof EngineError && cause.code === 'UNSUPPORTED_CAPABILITY')) throw cause;
      }
    });
  }

  async captureState(operation: EngineCall): Promise<EngineStorageData> {
    return this.stateLifecycle.capture(operation);
  }

  async restoreState(state: EngineStorageData, operation: EngineCall): Promise<void> {
    await this.stateLifecycle.restore(state, operation);
  }

  private requireStateAppId(label: string): string {
    if (this.bound === undefined) throw invalidState('the mobile engine is not started');
    const app = this.pinnedApp;
    if (app === undefined) {
      throw unsupported(
        `${label} needs \`app.bundleId\` or a build installed with \`app.install()\` on this worker`,
      );
    }
    if (!isValidAppId(app)) {
      throw unsupported(
        `${label} needs a bundle id or Android package name in \`app.bundleId\` (for example, "com.example.app"), not ${JSON.stringify(app)}`,
      );
    }
    return app;
  }

  async screenshot(options: EngineScreenshotOptions, operation: EngineCall, budget: InputBudget): Promise<Blob> {
    this.requireApp();
    if (options.fullPage === true) throw unsupported('a device screenshot captures the screen; there is no page beyond it to capture');
    if (options.clip !== undefined) throw unsupported('a device screenshot captures the whole screen; it takes no clip');
    const screen = await this.readScreen(operation, budget);
    const withheld = (reason: string): EngineError => new EngineError('ENGINE_FAILURE', `${reason}; screenshot withheld`, { retryable: false });
    const secure = secureBounds(screen);
    if (secure === undefined) {
      throw new ConfigurationError('POLICY_DENIED', 'a secure field on screen has no bounds to mask, so the screenshot is withheld');
    }
    const shot = await this.capture(screen, secure, false, operation, budget);
    if (operation.signal.aborted) throw cancelled('screenshot cancelled');
    switch (shot.problem) {
      case undefined:
        return new Blob([shot.data.slice()], { type: 'image/png' });
      case 'density-changed':
        throw withheld('the display density changed between the screen capture and the screenshot, so the secure fields on it can\'t be placed to mask them');
      case 'unreadable':
        throw withheld('the screenshot could not be read to mask the secure fields on screen');
      case 'size-mismatch': {
        const remedy = this.inDp() ? '. If the app window sits beside a side navigation bar, mobile({ platform: \'android\', coordinates: \'px\' }) masks it' : '';
        throw new EngineError('ENGINE_FAILURE', `the screenshot's size doesn't match the screen, so the secure fields on it can't be placed to mask them; screenshot withheld${remedy}`, { retryable: false });
      }
    }
  }

  private async capture(screen: Screen, secure: readonly Rect[], normalizeStatusBar: boolean, operation: EngineCall, budget: InputBudget): Promise<MaskedShot> {
    const { raw } = screen.capture;
    const shot = await runCommand('screenshot', () => budget.read((call) => this.requireDriver().screenshot({ format: 'png', normalizeStatusBar }, call)), operation.signal, this.where);
    const data = new Uint8Array(shot.data);
    if (secure.length === 0) return { data };
    if (this.options.platform === 'android' && shot.scale !== raw.scale) return { problem: 'density-changed' };
    try {
      const masked = await maskPng(data, secure, this.maskScale(screen));
      return masked === 'size-mismatch' ? { problem: masked } : { data: masked };
    } catch {
      return { problem: 'unreadable' };
    }
  }

  private async capturePixels(operation: EngineCall, screen: Screen, comparable: boolean, budget: InputBudget): Promise<{ pixels?: ObservationPixels; masked: number } | undefined> {
    const secure = secureBounds(screen);
    if (secure === undefined) return { masked: 0 };
    let shot: MaskedShot;
    try {
      shot = await this.capture(screen, secure, comparable, operation, budget);
    } catch (cause) {
      if ((cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') || isDensityUnknown(cause)) throw cause;
      return undefined;
    }
    if (operation.signal.aborted) throw cancelled('screenshot cancelled');
    if (shot.problem === 'unreadable') return undefined;
    if (shot.problem !== undefined) return { masked: 0 };
    const scale = this.options.platform === 'android' ? { scale: this.inDp() ? screen.capture.raw.scale : 1 } : {};
    return { pixels: { data: shot.data, mediaType: 'image/png', ...scale }, masked: secure.length };
  }

  private maskScale({ viewport, capture: { raw } }: Screen): PointScale {
    if (this.options.platform === 'ios') return { pointWidth: viewport.width, pointHeight: viewport.height };
    return this.inDp() ? { density: raw.scale, screen: viewport } : { physical: viewport };
  }
}

type MaskedShot = { readonly data: Uint8Array; readonly problem?: undefined } | { readonly problem: 'density-changed' | 'size-mismatch' | 'unreadable' };

function linkFailure(cause: Error, url: URL, target: string | undefined, where: string | undefined): EngineError | ConfigurationError {
  if (target !== undefined && isAppNotInstalled(cause)) {
    return new ConfigurationError('TEST_SETUP_FAILED', message(appNotInstalled(cause, target, where)));
  }
  if (cause instanceof ConfigurationError) return cause;
  if (!(cause instanceof EngineError)) return new EngineError('ENGINE_FAILURE', 'screen.navigate failed to open the link', { retryable: false });
  const label = linkLabel(url.href);
  let text = cause.message.replaceAll(url.href, () => label);
  if (url.username || url.password) text = text.replaceAll(url.href.slice(url.protocol.length + 1), () => label);
  if (url.search) text = text.replaceAll(url.search, '');
  if (url.hash) text = text.replaceAll(url.hash, '');
  return new EngineError(cause.code, text, { retryable: cause.retryable });
}
