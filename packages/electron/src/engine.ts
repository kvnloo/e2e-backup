import { createRequire } from 'node:module';
import {
  ConfigurationError,
  defineEngine,
  EngineError,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  portableAppPath,
  rejectUnknownKeys,
  rejectUnknownOptions,
  type Engine,
  type EngineSessionHandle,
  type EngineRuntime,
} from '@e2e-dev/core/engine';
import { electronExtension } from './electron.ts';
import { readWindow } from './page-reads.ts';
import { appPathProblem, describeExecutable, ensureElectronBinary, installedVersion, resolveExecutable } from './executable.ts';
import type { ElectronExtension } from './fixtures.ts';
import { checkCwd, checkLaunchArguments, resolveOptions, type ElectronAppOptions, type ElectronOptions, type ResolvedElectronOptions } from './options.ts';
import { ElectronSurface } from './surface.ts';

/**
 * The handle `electron()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface ElectronEngine extends Engine<undefined, 'electron', ElectronExtension> {}

/**
 * Each Electron context gets a separate app process and user-data directory.
 * `app.open({ restart: true })` preserves that directory. `context.storage.clear()`
 * quits the app and empties it. Windows are screens, and `screen` always
 * refers to the first window.
 */
export function electron(options: ElectronOptions): ElectronEngine {
  const resolved = resolveOptions(options);
  const app = validateApp(options?.app);
  const program = app.appPath ?? resolved.executablePath;
  if (program === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "electron() needs app.appPath, the Electron app's directory or main script, such as app: { appPath: '.' }; or name a packaged app with electron({ executablePath })",
    );
  }
  return defineEngine<undefined, 'electron', ElectronExtension>({
    name: 'electron',
    version: ownVersion(),
    platform: 'electron',
    appIdentity: ({ projectRoot }) => portableAppPath(program, projectRoot),
    replayProfile: () => (resolved.touchscreen ? { touchscreen: true } : undefined),
    doctor({ projectRoot }) {
      const executable = describeExecutable(projectRoot, resolved.executablePath, process.env);
      const checks: { id: string; status: 'pass' | 'warn' | 'fail'; message: string }[] = [{ id: 'electron', status: executable.status, message: executable.message }];
      const { appPath } = app;
      const problem = appPath === undefined ? undefined : appPathProblem(projectRoot, appPath);
      if (problem !== undefined) checks.push({ id: 'electron-app', status: 'fail', message: problem });
      return Promise.resolve(checks);
    },
    async provision({ projectRoot, signal, onEvent }) {
      await ensureElectronBinary(projectRoot, resolved.executablePath, process.env, (message) => onEvent({ type: 'notice', message }), signal);
      return {};
    },
    start: ({ projectRoot }) => Promise.resolve(startRuntime(resolved, app, projectRoot)),
  });
}

function startRuntime(options: ResolvedElectronOptions, app: ElectronAppOptions, projectRoot: string): EngineRuntime<ElectronExtension> {
  const executable = resolveExecutable(projectRoot, options.executablePath, process.env);
  const problem = app.appPath === undefined ? undefined : appPathProblem(projectRoot, app.appPath);
  if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', problem);
  checkCwd('electron({ cwd })', projectRoot, options.cwd, 'INVALID_CONFIG');
  const installed = installedVersion(projectRoot, options.executablePath, process.env);
  const open = new Set<ElectronSurface>();
  let disposed = false;
  return {
    async launch({ overrides, traced, onEvent, signal }) {
      rejectUnknownOptions('electron launch', overrides, []);
      if (disposed) throw new EngineError('INVALID_STATE', 'cannot open a context on a disposed Electron runtime', { retryable: false });
      if (signal.aborted) throw new EngineError('CANCELLED', 'opening the Electron handle was cancelled', { retryable: false });
      const surface = new ElectronSurface(options, {
        projectRoot,
        app,
        executable,
        env: process.env,
        ...(installed === undefined ? {} : { installed }),
        ...(traced === true ? { traced } : {}),
        ...(onEvent === undefined ? {} : { onEvent }),
        released: () => open.delete(surface),
      });
      open.add(surface);
      return electronHandle(surface);
    },
    async dispose(disposeOptions) {
      disposed = true;
      const surfaces = [...open];
      open.clear();
      await Promise.all(surfaces.map((surface) => surface.dispose(disposeOptions)));
    },
  };
}

const ACTIONS = { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'multiTap', 'setInputFilePayloads'], modifiers: true } as const;

export function electronHandle(surface: ElectronSurface): EngineSessionHandle<ElectronExtension> {
  return {
    domClasses: true,
    observe: (observeOptions, call) => surface.observe(observeOptions, call),
    locate: (expression, call) => surface.locate(expression, call),
    perform: (ref, action, call) => surface.perform(ref, action, call),
    actions: ACTIONS,
    performAt: (point, action, call) => surface.performAt(point, action, call),
    pointerActions: { kinds: POINTER_ACTION_KINDS },
    logs: true,
    errors: true,
    startFrames: (options, call) => surface.startFrames(options, call),
    stopFrames: (call) => surface.stopFrames(call),
    measureViewportIntersection: (ref, call) => surface.measureViewportIntersection(ref, call),
    info: () => Promise.resolve(surface.info()),
    back: (call) => surface.back(call),
    openApp: (options, call) => surface.openApp(options, call),
    reset: (call) => surface.reset(call),
    closeApp: (call) => surface.closeApp(call),
    flush: (call) => surface.flush(call),
    keyboard: {
      type: ({ text, replace }, call) => surface.typeText(text, { replace: replace === true }, call),
      press: ({ key, modifiers }, call) => surface.pressKey(modifiers === undefined || modifiers.length === 0 ? key : [...modifiers, key].join('+'), call),
    },
    screens: {
      list: (call) => surface.screens(call),
      url: (call) => readWindow(surface, call, (window) => window.page.url()),
      title: (call) => readWindow(surface, call, (window) => surface.currentTitle(window, call)),
      focus: async ({ id }, call) => surface.activateWindow(surface.screenWindow(id), call),
      close: async ({ id }, call) => surface.closeWindow(surface.screenWindow(id, { allowFailedTouch: true }), call),
    },
    artifacts: {
      screenshot: (screenshotOptions, call) => surface.screenshot(screenshotOptions, call),
      startVideo: (call) => surface.startVideo(call),
      stopVideo: () => surface.stopVideo(),
    },
    extend: (step) => electronExtension(surface, step),
    dispose: (disposeOptions) => surface.dispose(disposeOptions),
  };
}

const REFUSED_APP_KEYS: Readonly<Record<string, string>> = {
  url: 'app.url is declared, but an electron() target launches an app that loads its own pages; name the app with app.appPath, its directory or main script',
  basicAuth: 'app.basicAuth is declared, but an electron() target has no URL to send it to',
  linkBase: 'app.linkBase is declared, but an electron() target opens no links; the app loads its own pages',
  bundleId: 'app.bundleId is declared, which an electron() target cannot launch; name the app with app.appPath',
  permissions: 'app.permissions is declared, which an electron() target cannot set',
};

function validateApp(app: ElectronAppOptions = {}): ElectronAppOptions {
  if (typeof app !== 'object' || app === null || Array.isArray(app)) throw new ConfigurationError('INVALID_CONFIG', 'electron() app must be an object');
  const refused = Object.keys(REFUSED_APP_KEYS).find((key) => Reflect.get(app, key) !== undefined);
  if (refused !== undefined) throw new ConfigurationError('INVALID_CONFIG', REFUSED_APP_KEYS[refused]!);
  for (const [appKey, targetKey] of Object.entries({ identity: 'appIdentity', appIdentity: 'appIdentity', environment: 'environment' })) {
    if (Object.hasOwn(app, appKey)) {
      throw new ConfigurationError('INVALID_CONFIG', `app.${appKey} belongs on the target: { engine: electron({ app }), ${targetKey} }`);
    }
  }
  rejectUnknownKeys('app', app, ['appPath', 'launchArguments']);
  const { appPath, launchArguments } = app;
  if (appPath !== undefined && (typeof appPath !== 'string' || appPath.trim() === '')) throw new ConfigurationError('INVALID_CONFIG', 'app.appPath must be a path, the app\'s directory or main script');
  const args = launchArguments === undefined ? undefined : checkLaunchArguments(launchArguments);
  return { appPath, launchArguments: args };
}

function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
