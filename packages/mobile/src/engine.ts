/**
 * The agent-device engine for e2e: a mobile body built with the
 * public `defineEngine`, validated by the same rules and graded by the same
 * capabilities as any other engine. Core imports nothing from here; this
 * package imports the contract from `@e2e-dev/core/engine` and adds
 * `context.device` (`extend`) the way the browser engine adds its members.
 */

import { createRequire } from 'node:module';
import { createAgentDeviceClient } from 'agent-device';
import { ConfigurationError, defineEngine, obj, type EngineCall, type EngineHandle } from '@e2e-dev/core/engine';
import { DEVICE_ACTIONS, DEVICE_POINTER_ACTIONS } from './actions.ts';
import { mobileApp, validateApp } from './app.ts';
import type { MobileWorkerData } from './bindings.ts';
import { createDevice, type Device } from './device.ts';
import { mobileDoctor } from './doctor.ts';
import { linkTarget } from './links.ts';
import type { ClientFactory, MobileOptions, MobilePlatform } from './options.ts';
import { DevicePool } from './pool.ts';
import { surfaceSettings, type AgentDeviceSurface } from './surface.ts';
import type { InputBudget } from './support.ts';
import { MobileHandle, startWorker, type MobileRuntime } from './worker.ts';

/** What a `mobile()` target adds to a test's `context`. */
export interface MobileContextMembers {
  /** Deterministic device management on the context's device. */
  readonly device: Device;
}

/**
 * The handle `mobile()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface MobileEngine<Platform extends string = string> extends EngineHandle<MobileHandle, MobileWorkerData, Platform, MobileContextMembers> {}

/** The runtime behind each engine this package created, for `@e2e-dev/mobile/tools`. */
const runtimes = new WeakMap<EngineHandle, MobileRuntime>();

/**
 * Runs one operation under its call: its input budget, and the failure a
 * timed-out call ends with (`InputBudget.settle`). `mutates` marks an
 * operation whose commands may change the app without going through the
 * budget's `send`, such as a relaunch.
 */
async function operate<T>(
  handle: MobileHandle,
  label: string,
  call: EngineCall,
  run: (surface: AgentDeviceSurface, budget: InputBudget) => Promise<T>,
  mutates = false,
): Promise<T> {
  // Read inside the promise: a disposed handle's surface throws, and the call rejects with it.
  const { surface } = handle;
  const budget = surface.inputBudget(label, call);
  try {
    return await run(surface, budget);
  } catch (cause) {
    throw budget.settle(cause, mutates);
  }
}

/** Assembles the engine for one runtime. Exported for tests that script the client. */
export function buildEngine<Platform extends MobilePlatform>(runtime: MobileRuntime<Platform>): MobileEngine<Platform> {
  const { platform } = runtime.options;
  const engine = defineEngine<MobileHandle, MobileWorkerData, Platform, MobileContextMembers>({
    name: 'mobile',
    version: ownVersion(),
    spiVersion: 2,
    platform,
    validate: (app, options) => validateApp(app, options.fileApp === true, platform),
    // Under the `session` option or a session of its own: the checks bind no worker's device.
    doctor: (options) =>
      mobileDoctor(runtime.options, runtime.createClient, runtime.options.session ?? 'e2e-doctor', {
        app: mobileApp(options.app.declared),
        projectRoot: options.projectRoot,
        signal: options.signal,
        log: options.onNotice,
        ownsSession: (device) => runtime.pool.ownsSession(device),
      }),
    prepare: (options) =>
      runtime.pool.prepare({
        runId: options.runId,
        targetName: options.targetName,
        app: mobileApp(options.app.declared),
        projectRoot: options.projectRoot,
        slots: options.maxWorkers,
        env: process.env,
        signal: options.signal,
        log: options.onNotice,
      }),
    start: (options) => startWorker(runtime, options),
    observe: (handle, options, call) => operate(handle, 'observe', call, (surface, budget) => surface.observe(call, options, budget)),
    locate: (handle, expression, call) => operate(handle, 'locate', call, (surface, budget) => surface.locate(expression, call, budget)),
    measureViewportIntersection: (handle, ref, call) =>
      operate(handle, 'viewport intersection', call, (surface, budget) => surface.viewportIntersection(ref, call, budget)),
    perform: (handle, ref, action, call) => operate(handle, action.kind, call, (surface, budget) => surface.perform(ref, action, call, budget)),
    actions: { kinds: DEVICE_ACTIONS },
    performAt: (handle, point, action, call) => operate(handle, action.kind, call, (surface, budget) => surface.performAt(point, action, call, budget)),
    pointerActions: { kinds: DEVICE_POINTER_ACTIONS },
    info: async (handle) => handle.surface.info(),
    // A device app has no URL: `navigate` opens a link (`app.open(path)` on a
    // target with `app.linkBase`) in the pinned app, as `device.openLink` would.
    navigate: (handle, { url }, call) =>
      operate(handle, 'open link', call, (surface, budget) => surface.openLink(linkTarget(url), undefined, call.signal, budget)),
    back: (handle, call) => operate(handle, 'back', call, (surface, budget) => surface.back(call, budget)),
    restart: (handle, call) => operate(handle, 'restart', call, (surface) => surface.restart(call), true),
    reset: (handle, call) => operate(handle, 'reset', call, (surface) => surface.reset(call), true),
    keyboard: {
      type: (handle, { text, replace }, call) =>
        operate(handle, 'type', call, (surface, budget) => surface.typeText(text, { replace: replace === true }, call, budget)),
      press: (handle, { key, modifiers }, call) =>
        operate(handle, 'press', call, (surface, budget) => surface.pressFocusedKey(modifiers === undefined || modifiers.length === 0 ? key : `${modifiers.join('+')}+${key}`, call, budget)),
      dismiss: (handle, call) => operate(handle, 'keyboard dismiss', call, (surface, budget) => surface.dismissKeyboard(call.signal, budget)),
    },
    artifacts: {
      screenshot: (handle, options, call) => operate(handle, 'screenshot', call, (surface, budget) => surface.screenshot(options, call, budget)),
      startVideo: (handle, call) => operate(handle, 'start video', call, (surface) => surface.startVideo(call)),
      stopVideo: (handle, call) => operate(handle, 'stop video', call, (surface) => surface.stopVideo(call)),
    },
    extend: (handle, step, screen) => ({ context: { device: createDevice(handle, step, screen) } }),
  });
  runtimes.set(engine, runtime);
  return engine;
}

/** Creates one agent-device engine: one device per worker; a test launches the pinned app with `app.open()`. */
export function mobile<Platform extends MobilePlatform>(options: MobileOptions<Platform>): MobileEngine<Platform> {
  // The type requires it; `e2e mcp`'s `open_session {engine}` calls this with the JSON an agent wrote.
  const platform: unknown = (options as Partial<MobileOptions> | undefined)?.platform;
  if (platform !== 'ios' && platform !== 'android') {
    throw new ConfigurationError('INVALID_CONFIG', `mobile() needs platform: 'ios' or 'android', got ${JSON.stringify(platform) ?? 'no platform'}`);
  }
  const factory: ClientFactory = (session, connection) => {
    // A provider's local daemon must not inherit the user's remote-daemon connection.
    const local = connection?.client?.stateDir !== undefined && connection.daemon === undefined;
    return createAgentDeviceClient(
      obj({
        ...connection?.client,
        session,
        daemonBaseUrl: local ? '' : connection?.daemon?.baseUrl,
        daemonAuthToken: local ? '' : connection?.daemon?.authToken,
        daemonTransport: local ? 'auto' as const : undefined,
      }),
    );
  };
  return buildEngine(mobileRuntime(options, factory));
}

/** The runtime one engine's workers share; `INVALID_CONFIG` for options `mobile()` does not take. */
export function mobileRuntime<Platform extends MobilePlatform>(options: MobileOptions<Platform>, createClient: ClientFactory): MobileRuntime<Platform> {
  const settings = surfaceSettings(options);
  return { options, createClient, pool: new DevicePool(options, createClient), settings, open: new Set() };
}

/** The runtime behind a handle this package created; undefined for any other engine. */
export function runtimeOf(engine: EngineHandle): MobileRuntime | undefined {
  return runtimes.get(engine);
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
