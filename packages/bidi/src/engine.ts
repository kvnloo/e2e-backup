/**
 * The experimental WebDriver BiDi engine for e2e: a browser driven through
 * the W3C WebDriver BiDi protocol, built with the public `defineEngine`,
 * validated by the same rules and graded by the same capabilities as any
 * other engine. Firefox speaks BiDi itself; Chromium speaks it through the
 * chromium-bidi mapper, which this package runs in a child process over
 * the browser's DevTools endpoint. Core imports nothing from here, and this
 * package imports nothing from another engine and no automation library.
 * It adds `context.browser`, a subset of `@e2e-dev/web`'s `browser` with the
 * same names, and `locator` and `frameLocator` on each screen.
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
  type EngineDoctorCheck,
  type EngineDoctorOptions,
  type EngineHandle,
  type EngineValidateOptions,
} from '@e2e-dev/core/engine';
import { createBrowser } from './browser.ts';
import type { BidiContextMembers } from './fixtures.ts';
import { describeBrowser, ensureBrowser } from './install/index.ts';
import { isExecutableFile } from './launch/executable.ts';
import { resolveOptions, type BidiOptions, type ResolvedBidiOptions } from './options.ts';
import { screenMembers, urlResolver } from './page-members.ts';
import type { BidiSurface } from './surface.ts';
import { BidiWorker } from './worker.ts';

/**
 * The handle `bidi()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface BidiEngine extends EngineHandle<EngineDisposable, undefined, 'web', BidiContextMembers> {}

/** App fields that describe an installed native app, which a browser target cannot open. */
const NATIVE_APP_KEYS = ['bundleId', 'appPath', 'launchArguments'] as const;

/**
 * Creates one WebDriver BiDi engine: one browser per worker, launched from a
 * pinned build the engine downloads (or `executablePath`), and one user
 * context per handle, so every context starts with no cookies, storage, or
 * tabs of another and runs beside the others on the same browser.
 * Experimental: `context.browser` covers navigation, reads, `evaluate`, the
 * keyboard and mouse, cookies, the viewport, dialogs, and tabs; routes, the
 * clock, downloads, and video are not implemented yet.
 */
export function bidi(options: BidiOptions = {}): BidiEngine {
  const resolved = resolveOptions(options);
  return defineEngine<BidiSurface, undefined, 'web', BidiContextMembers>({
    name: 'bidi',
    version: ownVersion(),
    spiVersion: 2,
    platform: 'web',
    validate: (app, validateOptions) => validate(app, validateOptions),
    doctor: (doctorOptions) => doctor(resolved, doctorOptions),
    async prepare({ headed, signal, onNotice }) {
      // The pinned build the run takes (Chromium's headless shell unless it is headed), unless `executablePath` names one.
      if (resolved.executablePath === undefined) await ensureBrowser(resolved.browser, headed, { env: process.env, log: onNotice, signal });
      return {};
    },
    start: (startOptions) => BidiWorker.start(resolved, startOptions),
    observe: (handle, observeOptions, call) => handle.observe(observeOptions, call),
    locate: (handle, expression, call) => handle.locate(expression, call),
    perform: (handle, ref, action, call) => handle.perform(ref, action, call),
    actions: { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'multiTap', 'scrollTo'], modifiers: true },
    performAt: (handle, point, action, call) => handle.performAt(point, action, call),
    pointerActions: { kinds: POINTER_ACTION_KINDS },
    readStyle: (handle, ref, properties, call) => handle.readStyle(ref, properties, call),
    measureViewportIntersection: (handle, ref, call) => handle.measureViewportIntersection(ref, call),
    info: async (handle) => handle.info(),
    navigate: (handle, { url }, call) => handle.navigate(url, 'complete', call, 'navigation'),
    back: (handle, call) => handle.back(call),
    resize: (handle, size, call) => handle.resize(size, call),
    restart: (handle, call) => handle.restart(call),
    reset: (handle, call) => handle.reset(call),
    flush: (handle, call) => handle.flush(call),
    keyboard: {
      type: (handle, { text, replace }, call) => handle.typeText(text, replace === true, call),
      press: (handle, { key, modifiers }, call) => handle.pressKey(modifiers === undefined || modifiers.length === 0 ? key : [...modifiers, key].join('+'), call),
    },
    screens: {
      list: (handle, call) => handle.listScreens(call),
      focus: (handle, { id }, call) => handle.focusScreen(id, call),
      close: (handle, { id }, call) => handle.closeScreen(id, call),
      open: (handle, call) => handle.openScreen(call),
    },
    storage: {
      get: (handle, call) => handle.getStorage(call),
      set: (handle, storage, call) => handle.setStorage(storage, call),
    },
    artifacts: {
      // Both browsers paint the whole page past the viewport, and the masks with it.
      screenshot: (handle, screenshotOptions, call) => handle.screenshot(screenshotOptions, call),
    },
    extend(handle, step) {
      const resolveUrl = urlResolver(handle.app);
      return {
        context: { browser: createBrowser(handle, step, resolveUrl) },
        screen: (screen, _info, screenStep) => ({ ...screenMembers(handle, screen, screenStep, resolveUrl) }),
      };
    },
  });
}

/** A bidi target opens its app at `app.url`, over http(s): it has no installed app, sets no permissions, and reads no local file yet. */
function validate(app: EngineAppDeclaration, { fileApp }: EngineValidateOptions): void {
  for (const key of NATIVE_APP_KEYS) {
    if (app[key] !== undefined) throw new ConfigurationError('INVALID_CONFIG', `declares app.${key}, which describes an installed device app; a bidi() target opens app.url`);
  }
  if (app.url === undefined) throw new ConfigurationError('INVALID_CONFIG', "needs app.url: bidi() opens the app at a URL, such as app: { url: 'http://localhost:3000' }");
  if (fileApp === true) throw new ConfigurationError('INVALID_CONFIG', 'names a file for app.url, which a bidi() target cannot open yet: serve it over http(s)');
  if (app.permissions !== undefined) throw new ConfigurationError('INVALID_CONFIG', 'declares app.permissions, which a bidi() target cannot set yet');
  if (app.basicAuth !== undefined) throw new ConfigurationError('INVALID_CONFIG', 'declares app.basicAuth, which a bidi() target cannot send yet');
}

/** For `e2e doctor`: whether a run has a browser to start. */
async function doctor(options: ResolvedBidiOptions, { projectRoot, headed }: EngineDoctorOptions): Promise<readonly EngineDoctorCheck[]> {
  if (options.executablePath !== undefined) {
    const executable = path.resolve(projectRoot, options.executablePath);
    if (!isExecutableFile(executable)) return [{ id: 'browser', status: 'fail', message: `bidi({ executablePath }) names ${executable}, which is not an executable file` }];
    return [{ id: 'browser', status: 'pass', message: `${options.browser} at ${executable}` }];
  }
  const found = describeBrowser(options.browser, headed, process.env);
  return [{ id: 'browser', status: found.status, message: found.message }];
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
