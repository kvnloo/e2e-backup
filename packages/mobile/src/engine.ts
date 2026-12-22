import { createRequire } from 'node:module';
import { createAgentDeviceClient, ensureDaemon } from 'agent-device';
import { canonicalDigest, ConfigurationError, defineEngine, portableAppPath, raceAbort, type Engine, type EngineExtensionOf } from '@e2e-dev/core/engine';
import { localHost } from './local-host.ts';
import { obj } from './objects.ts';
import { validateApp } from './app.ts';
import { attachTarget, prepareAttached } from './attach.ts';
import type { MobileResource } from './bindings.ts';
import type { MobileContext } from './fixtures.ts';
import { mobileDoctor } from './doctor.ts';
import { prepareLeased } from './leased.ts';
import type { ClientFactory, MobileOptions, MobilePlatform } from './options.ts';
import { PLATFORMS } from './platforms.ts';
import { ambientDaemonIsLocal, DevicePool } from './pool.ts';
import { pruneDirtySlotLedger, receiptDirectory } from './state/lifecycle.ts';
import { surfaceSettings } from './surface.ts';
import { startWorker, type MobileRuntime } from './worker.ts';

/** What a mobile handle's `extend` returns, as the `mobile()` engine's type carries it. */
export type MobileExtension = EngineExtensionOf<MobileContext>;

/** Select one local device by name, simulator UDID, or Android or Vega serial for this launch. */
export interface MobileLaunchOptions {
  readonly device: string;
}

/**
 * The handle `mobile()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface MobileEngine<Platform extends string = string> extends Engine<MobileResource, Platform, MobileExtension, MobileLaunchOptions> {}

const runtimes = new WeakMap<Engine, MobileRuntime>();

export function buildEngine<Platform extends MobilePlatform>(runtime: MobileRuntime<Platform>): MobileEngine<Platform> {
  const { app, options: { platform } } = runtime;
  const appPath = portableAppPath(app.appPath);
  const appIdentity = app.bundleId ?? appPath;
  const engine = defineEngine<MobileResource, Platform, MobileExtension, MobileLaunchOptions>({
    name: 'mobile',
    version: ownVersion(),
    replayProfile: () => undefined,
    platform,
    ...(appIdentity === undefined ? {} : { appIdentity }),
    appFingerprint: canonicalDigest({ ...app, appPath }),
    reportAppFingerprint: ({ projectRoot }) => canonicalDigest({ ...app, appPath: portableAppPath(app.appPath, projectRoot) }),
    validateOverrides: (overrides) => { runtime.pool.launchDevice(overrides); },
    doctor: async (options) => mobileDoctor(runtime, {
      app,
      projectRoot: options.projectRoot,
      signal: options.signal,
      log: (message) => options.onEvent({ type: 'notice', message }),
    }),
    provision: async (options) => {
      const info = {
        runId: options.runId,
        targetName: options.targetName,
        app,
        projectRoot: options.projectRoot,
        slots: options.demand,
        device: runtime.pool.launchDevice(options.overrides),
        reservedDevices: runtime.pool.reservations(options.reservedResources),
        env: process.env,
        signal: options.signal,
        log: (message: string) => options.onEvent({ type: 'notice', message }),
      };
      const { provider } = runtime.pool;
      let provisioned;
      if (provider !== undefined) {
        provisioned = await prepareLeased(runtime, provider, info);
      } else {
        const attached = await attachTarget(runtime, info.signal, info);
        if (attached !== undefined) {
          provisioned = prepareAttached(runtime, attached, info);
        } else {
          await runtime.ensureDaemon(options.signal);
          provisioned = await runtime.pool.prepareLocal(info);
        }
      }
      if (!provisioned.resources?.length) return provisioned;
      const receiptDir = receiptDirectory();
      return {
        ...provisioned,
        resources: provisioned.resources.map((resource) => ({ ...resource, receiptDir })),
        dispose: async (call) => {
          try {
            await provisioned.dispose?.(call);
          } finally {
            pruneDirtySlotLedger(receiptDir);
          }
        },
      };
    },
    start: (options) => startWorker(runtime, options),
  });
  runtimes.set(engine, runtime);
  return engine;
}

/** Creates one agent-device engine: one device per worker; a test launches the pinned app with `app.open()`. */
export function mobile<Platform extends MobilePlatform>(options: MobileOptions<Platform>): MobileEngine<Platform> {
  const platform: unknown = (options as Partial<MobileOptions> | undefined)?.platform;
  if (typeof platform !== 'string' || !Object.hasOwn(PLATFORMS, platform)) {
    throw new ConfigurationError('INVALID_CONFIG', `mobile() needs platform: 'ios', 'android', or 'vega', got ${JSON.stringify(platform) ?? 'no platform'}`);
  }
  const factory: ClientFactory = (session, connection) => {
    const local = connection?.client?.stateDir !== undefined && connection.daemon === undefined;
    return createAgentDeviceClient(
      obj({
        ...connection?.client,
        session,
        daemonBaseUrl: connection?.daemon?.baseUrl,
        daemonAuthToken: connection?.daemon?.authToken,
        coordinateUnit: platform === 'android' && options.coordinates !== 'px' ? 'dp' as const : undefined,
      }),
      local ? { host: localHost() } : {},
    );
  };
  return buildEngine(mobileRuntime(options, factory, ensureLocalDaemon));
}

async function ensureLocalDaemon(): Promise<void> {
  if (ambientDaemonIsLocal()) await ensureDaemon();
}

export function mobileRuntime<Platform extends MobilePlatform>(
  options: MobileOptions<Platform>,
  createClient: ClientFactory,
  startDaemon: () => Promise<void> = async () => {},
  app = validateApp(options.app, options.platform),
): MobileRuntime<Platform> {
  const settings = surfaceSettings(options);
  return {
    options,
    app,
    createClient,
    pool: new DevicePool(options, createClient),
    settings,
    open: new Set(),
    ensureDaemon: (signal) => raceAbort(startDaemon, signal, 'starting the agent-device daemon'),
  };
}

export function runtimeOf(engine: Engine): MobileRuntime | undefined {
  return runtimes.get(engine);
}

function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
