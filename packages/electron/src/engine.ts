/**
 * The Electron engine for e2e: an Electron app's body built with the public
 * `defineEngine`, validated by the same rules and graded by the same
 * capabilities as any other engine. Core imports nothing from here, and this
 * package imports nothing from another engine and no automation library: the
 * contract comes from `@e2e-dev/core/engine`, and it speaks the DevTools
 * protocol itself. It adds `context.electron` and each screen's members the
 * way the browser engine adds its own.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import {
  ConfigurationError,
  defineEngine,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  type EngineAppDeclaration,
  type EngineDisposable,
  type EngineHandle,
  type EngineValidateOptions,
  type EngineValidateResult,
  type EngineWorker,
} from '@e2e-dev/core/engine';
import { electronExtension } from './electron.ts';
import { appPathProblem, describeExecutable, ensureElectronBinary, installedVersion, resolveExecutable } from './executable.ts';
import type { ElectronContextMembers } from './fixtures.ts';
import { checkCwd, checkLaunchArguments, electronApp, ownedArgument, resolveOptions, type ElectronOptions, type ResolvedElectronOptions } from './options.ts';
import { ElectronSurface } from './surface.ts';

/**
 * The handle `electron()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration. Its
 * handles stay opaque: only the engine reads inside one.
 */
export interface ElectronEngine extends EngineHandle<EngineDisposable, undefined, 'electron', ElectronContextMembers> {}

/**
 * Creates one Electron engine. A test launches the app with `app.open()`, on
 * an empty user-data directory of its context's own; `app.restart()`
 * relaunches it on the same data, `app.clearState()` on empty data, and every
 * context ends with its app quit. Each `context.create()` opens another app
 * process on a user-data directory of its own. Its windows are the screens
 * of a context, which the agent and a screen's `activate()` switch between:
 * `screen` stays on the first, whichever one is active.
 */
export function electron(options: ElectronOptions = {}): ElectronEngine {
  const resolved = resolveOptions(options);
  return defineEngine<ElectronSurface, undefined, 'electron', ElectronContextMembers>({
    name: 'electron',
    version: ownVersion(),
    spiVersion: 2,
    platform: 'electron',
    validate: (app, validateOptions) => validate(app, validateOptions, resolved.executablePath),
    doctor({ app, projectRoot }) {
      const executable = describeExecutable(projectRoot, resolved.executablePath, process.env);
      const checks: { id: string; status: 'pass' | 'warn' | 'fail'; message: string }[] = [{ id: 'electron', status: executable.status, message: executable.message }];
      const { appPath } = electronApp(app.declared);
      const problem = appPath === undefined ? undefined : appPathProblem(projectRoot, appPath);
      if (problem !== undefined) checks.push({ id: 'electron-app', status: 'fail', message: problem });
      return Promise.resolve(checks);
    },
    async prepare({ projectRoot, signal, onNotice }) {
      await ensureElectronBinary(projectRoot, resolved.executablePath, process.env, onNotice, signal);
      return {};
    },
    start: ({ app, projectRoot }) => Promise.resolve(startWorker(resolved, electronApp(app.declared), projectRoot)),
    observe: (surface, observeOptions, call) => surface.observe(observeOptions, call),
    locate: (surface, expression, call) => surface.locate(expression, call),
    readStyle: (surface, ref, properties, call) => surface.readStyle(ref, properties, call),
    measureViewportIntersection: (surface, ref, call) => surface.measureViewportIntersection(ref, call),
    perform: (surface, ref, action, call) => surface.perform(ref, action, call),
    actions: { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'multiTap', 'setInputFilePayloads'], modifiers: true },
    performAt: (surface, point, action, call) => surface.performAt(point, action, call),
    pointerActions: { kinds: POINTER_ACTION_KINDS },
    info: (surface) => Promise.resolve(surface.info()),
    // No `navigate`: an Electron app loads its own pages, so the runner serves `app.open()` with `restart`, a fresh launch.
    back: (surface, call) => surface.back(call),
    restart: (surface, call) => surface.restart(call),
    reset: (surface, call) => surface.reset(call),
    flush: (surface, call) => surface.flush(call),
    keyboard: {
      type: (surface, { text, replace }, call) => surface.typeText(text, { replace: replace === true }, call),
      press: (surface, { key, modifiers }, call) => surface.pressKey(modifiers === undefined || modifiers.length === 0 ? key : [...modifiers, key].join('+'), call),
    },
    // No `open`: only the app opens a window.
    screens: {
      list: (surface, call) => surface.screens(call),
      focus: async (surface, { id }, call) => surface.activateWindow(surface.screenWindow(id), call),
      close: async (surface, { id }, call) => surface.closeWindow(surface.screenWindow(id), call),
    },
    artifacts: {
      // Chromium paints the whole page past the viewport, and the masks with it.
      screenshot: (surface, screenshotOptions, call) => surface.screenshot(screenshotOptions, call),
      startVideo: (surface, call) => surface.startVideo(call),
      stopVideo: (surface) => surface.stopVideo(),
    },
    extend: (surface, step, screen) => electronExtension(surface, step, screen),
  });
}

/**
 * One worker: the binary resolved and the app checked once, so a wrong path
 * is one error rather than every test's launch failing. Every handle it opens
 * launches an app process of its own, on a user-data directory of its own.
 */
function startWorker(options: ResolvedElectronOptions, app: ReturnType<typeof electronApp>, projectRoot: string): EngineWorker<ElectronSurface> {
  const executable = resolveExecutable(projectRoot, options.executablePath, process.env);
  const problem = app.appPath === undefined ? undefined : appPathProblem(projectRoot, app.appPath);
  if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', problem);
  checkLaunchArguments(app.launchArguments);
  checkCwd('electron({ cwd })', projectRoot, options.cwd, 'INVALID_CONFIG');
  const installed = installedVersion(projectRoot, options.executablePath, process.env);
  const open = new Set<ElectronSurface>();
  return {
    open({ traced, onEvent, onError }) {
      const surface = new ElectronSurface(options, {
        projectRoot,
        app,
        executable,
        env: process.env,
        ...(installed === undefined ? {} : { installed }),
        ...(traced === true ? { traced } : {}),
        ...(onEvent === undefined ? {} : { onEvent }),
        ...(onError === undefined ? {} : { onError }),
        released: () => open.delete(surface),
      });
      open.add(surface);
      return Promise.resolve(surface);
    },
    async dispose(disposeOptions) {
      const surfaces = [...open];
      open.clear();
      await Promise.all(surfaces.map((surface) => surface.dispose(disposeOptions)));
    },
  };
}

/**
 * An Electron target names the app the Electron binary runs, `app.appPath`
 * (its directory or main script), unless `executablePath` names a packaged
 * app that knows its own. It has no URL: the app loads its own pages. The
 * app's identity, which binds saved sessions and keys the cache, is the
 * declared `appPath`; a packaged app gets none, so declare `app.identity`
 * to tell two packaged apps of one target apart.
 */
function validate(app: EngineAppDeclaration, { fileApp }: EngineValidateOptions, executablePath: string | undefined): EngineValidateResult {
  if (app.url !== undefined || fileApp === true) {
    throw new ConfigurationError('INVALID_CONFIG', 'declares app.url, but an electron() target launches an app that loads its own pages; name the app with app.appPath, its directory or main script');
  }
  if (app['bundleId'] !== undefined) throw new ConfigurationError('INVALID_CONFIG', 'declares app.bundleId, which an electron() target cannot launch; name the app with app.appPath');
  if (app['permissions'] !== undefined) throw new ConfigurationError('INVALID_CONFIG', 'declares app.permissions, which an electron() target cannot set');
  const { appPath, launchArguments } = app;
  if (appPath !== undefined && typeof appPath !== 'string') throw new ConfigurationError('INVALID_CONFIG', 'app.appPath must be a path');
  if (launchArguments !== undefined && !(Array.isArray(launchArguments) && launchArguments.every((argument) => typeof argument === 'string'))) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.launchArguments must be a list of strings on an electron() target');
  }
  const owned = launchArguments?.map((argument: string) => ownedArgument(argument)).find((reason: string | undefined) => reason !== undefined);
  if (owned !== undefined) throw new ConfigurationError('INVALID_CONFIG', `app.launchArguments ${owned}`);
  if (appPath === undefined && executablePath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "needs app.appPath, the Electron app's directory or main script, such as app: { appPath: '.' }; or name a packaged app with electron({ executablePath })",
    );
  }
  // The declared path, relative and with `/`, names the same app on every machine and OS. A
  // packaged app's executablePath is this machine's install location, so it names none.
  return appPath === undefined ? {} : { appIdentity: path.posix.normalize(appPath.split(path.sep).join('/')) };
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
