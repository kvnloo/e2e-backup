/**
 * What an `electron()` target adds to `context`, flat, and the deprecated
 * `electron` fixture: what a test asks of the Electron app itself rather
 * than of a control in a window. Each call is recorded as an
 * `electron.<method>` step bounded by the action timeout unless it says
 * otherwise. A call that reads or acts on the app needs it running:
 * `app.open()` it first. `app.userDataDir` and `context.onDialog` are set
 * up before it.
 */

import { types } from 'node:util';
import {
  ConfigurationError,
  expectable,
  TestError,
  type EngineCall,
  type EngineStepFactory,
  type Expectable,
  type ScreenScope,
} from '@e2e-dev/core/engine';
import type { DialogHandler } from './dialogs.ts';
import { WindowConditions } from './expectation.ts';
import { holdsSecret, selectorLocator, timeoutOption } from './fixture-arguments.ts';
import type {
  Electron,
  ElectronApp,
  ElectronAppOpenOptions,
  ElectronContextMembers,
  ElectronLaunchOptions,
  ElectronExpectation,
  ElectronExtension,
  ElectronMainModule,
  ElectronMenu,
  ElectronMetadata,
  ElectronWindow,
  WindowMatcher,
} from './fixtures.ts';
import { inputMembers } from './input-members.ts';
import { checkLaunchOptions } from './options.ts';
import { createScreenMembers } from './screen-members.ts';
import type { ElectronSurface } from './surface.ts';
import type { AppWindow } from './windows.ts';

/**
 * What an `electron()` target adds over a handle: the app's members flat on
 * `context`, its versions in `context.metadata`, the deprecated `electron`
 * fixture (the same object as the members), and each screen's own members.
 * `step` records each call as a step of the attempt, within its budget; a
 * call that names no screen goes to the shown window, as `focused` does.
 */
export function electronExtension(surface: ElectronSurface, step: EngineStepFactory, focused: ScreenScope): ElectronExtension {
  const { electron, members, app } = createElectron(surface, step, focused);
  return {
    context: members,
    metadata: electronMetadata(surface),
    aliases: { electron },
    app,
    appOpen: step(
      { name: 'app.open', label: (options?: unknown) => (isRecord(options) && options['restart'] === true ? '{ restart: true }' : ''), opens: true, timeout: (options?: unknown) => timeoutOption(options) ?? 'lifecycle' },
      async (call, options?: unknown) => {
        if (options !== undefined && !isRecord(options)) throw new TestError('INVALID_ARGUMENT', 'app.open() takes { restart, timeout, launchArguments, env, cwd }');
        const { restart, ...launch } = (options ?? {}) as ElectronAppOpenOptions;
        if (restart !== undefined && typeof restart !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'app.open() option restart must be a boolean');
        await surface.openApp(launchExtra(surface, launch, 'app.open'), restart === true, call);
      },
    ),
    screen: (screen, _info, screenStep) => createScreenMembers(surface, screen, screenStep, conditionsOf(surface)),
    keyboard: (_core, _info, screenStep) => inputMembers(surface, screenStep, 'screen').keyboard,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What a launch adds to the target's arguments and variables, checked, or
 * undefined for options that add nothing, which keep what an earlier
 * launch added.
 */
function launchExtra(surface: ElectronSurface, options: ElectronLaunchOptions | undefined, api: 'app.open' | 'electron.launch') {
  // A secret would reach the app's command line or environment, where any process can read it.
  if (holdsSecret(options)) throw new ConfigurationError('POLICY_DENIED', `${api}() cannot take a secret in its arguments or variables`);
  const checked = checkLaunchOptions(options, surface.root, api);
  return LAUNCH_EXTRA_KEYS.some((key) => options?.[key] !== undefined) ? checked : undefined;
}

/** The deprecated `electron.launch()`: relaunches the app with arguments and variables of the test's own added to the target's. */
function launchStep(surface: ElectronSurface, step: EngineStepFactory): (options?: ElectronLaunchOptions) => Promise<void> {
  return step({ name: 'electron.launch', opens: true, timeout: (options?: ElectronLaunchOptions) => timeoutOption(options) ?? 'lifecycle' }, async (call, options?: ElectronLaunchOptions) => {
    await surface.launchWith(launchExtra(surface, options, 'electron.launch'), call);
  });
}

/** The options that add to a launch, beside its `timeout`. */
const LAUNCH_EXTRA_KEYS = ['launchArguments', 'env', 'cwd'] as const satisfies readonly (keyof ElectronLaunchOptions)[];

/** `context.metadata` for one handle: the versions its last launch reported, else the installed binary's, read on each access. */
function electronMetadata(surface: ElectronSurface): ElectronMetadata {
  const fact = (name: string): string | undefined => {
    const value = surface.info()[name];
    return value === undefined || value === '' ? undefined : value;
  };
  return {
    get version() {
      return fact('electron');
    },
    get chromium() {
      return fact('chromium');
    },
  };
}

/**
 * The window conditions every `context` over one surface shares,
 * however many times the engine's `extend` builds one. Window handles are
 * not shared: each records its calls as steps of the `extend` that made it,
 * so they are kept per `context`.
 */
const sharedConditions = new WeakMap<ElectronSurface, WindowConditions>();

function conditionsOf(surface: ElectronSurface): WindowConditions {
  let conditions = sharedConditions.get(surface);
  if (conditions === undefined) sharedConditions.set(surface, (conditions = new WindowConditions(surface)));
  return conditions;
}

/** The members flat on `context`, the app's, and the deprecated `electron` with all of them, over one surface. */
function createElectron(
  surface: ElectronSurface,
  step: EngineStepFactory,
  focused: ScreenScope,
): { readonly electron: Electron; readonly members: ElectronContextMembers; readonly app: Pick<ElectronApp, 'userDataDir' | 'menu' | 'evaluate'> } {
  const conditions = conditionsOf(surface);
  /** One handle per window, so a window is one object in this `context`. */
  const handles = new WeakMap<AppWindow, ElectronWindow>();
  const windowStep = <Args extends unknown[], Result>(api: string, run: (call: EngineCall, window: AppWindow, ...args: Args) => Promise<Result>) =>
    (window: AppWindow) => step<Args, Result>({ name: `window.${api}` }, (call, ...args) => run(call, window, ...args));
  const title = windowStep<[], string>('title', (call, window) => surface.windowTitle(window, call));
  const windowUrl = windowStep<[], string>('url', (_call, window) => Promise.resolve(window.page.url()));
  const evaluateIn = windowStep<[(arg: unknown) => unknown, unknown], unknown>('evaluate', async (call, window, fn, arg) => {
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'window.evaluate cannot take a secret as its argument: fill it into a field with locator.fill');
    return await surface.evaluateInWindow(window, fn, arg, call);
  });
  const reload = windowStep<[], void>('reload', (call, window) => surface.reloadWindow(window, call));
  const activate = windowStep<[], void>('activate', (call, window) => surface.activateWindow(window, call));
  const close = windowStep<[], void>('close', (call, window) => surface.closeWindow(window, call));
  const handle = (window: AppWindow): ElectronWindow => {
    const known = handles.get(window);
    if (known !== undefined) return known;
    const evaluate = evaluateIn(window);
    const made: ElectronWindow = {
      title: title(window),
      url: windowUrl(window),
      isActive: () => surface.isActiveWindow(window),
      isClosed: () => window.page.isClosed(),
      evaluate: <R, A>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R> => evaluate(fn as (arg: unknown) => unknown, arg) as Promise<R>,
      reload: reload(window),
      activate: activate(window),
      close: close(window),
    };
    handles.set(window, made);
    return made;
  };
  const windowTimeout = (_trigger: unknown, options?: { readonly timeout?: number }): number | undefined => timeoutOption(options);
  const evaluateStep = (api: 'app.evaluate' | 'electron.evaluate') => {
    const run = step({ name: api }, async (call, fn: (electron: ElectronMainModule, arg: unknown) => unknown, arg: unknown) => {
      // A secret handle would reach the main process as its name and purpose, never its value: refused, as every JSON sink refuses one.
      if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', `${api} cannot take a secret as its argument: resolve the value in the test and pass a string, or keep it out of the main process`);
      return await surface.evaluate(fn, arg, call);
    });
    return <R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg?: A): Promise<R> => run(fn as (electron: ElectronMainModule, arg: unknown) => unknown, arg) as Promise<R>;
  };
  const menuOf = (prefix: 'app' | 'electron'): ElectronMenu => ({
    items: step({ name: `${prefix}.menu.items` }, (call) => surface.menuItems(call)),
    click: step(
      { name: `${prefix}.menu.click`, label: (path: readonly (string | RegExp)[]) => (Array.isArray(path) ? path.map(String).join(' > ') : ''), timeout: (_path, options?: { readonly timeout?: number }) => timeoutOption(options) },
      async (call, path: readonly (string | RegExp)[], _options?: { readonly timeout?: number }) => {
        // `Array.from` reads a hole as undefined, which `every` would skip.
        if (!Array.isArray(path) || path.length === 0 || !Array.from(path).every(isPattern)) {
          throw new TestError('INVALID_ARGUMENT', `${prefix}.menu.click() takes the item's path from the menu bar down, a string or a RegExp per level: ['File', 'Save']`);
        }
        await surface.clickMenu(path, call);
      },
    ),
  });
  const electron: Omit<Electron, keyof Expectable<ElectronExpectation>> = {
    waitForURL: step({ name: 'electron.waitForURL', verifies: true, label: (url: string | RegExp) => String(url), timeout: (_url, options?: { readonly timeout?: number }) => timeoutOption(options) ?? 'assertion' }, (call, url: string | RegExp, options?: { readonly timeout?: number }) =>
      conditions.waitForURL('electron.waitForURL', url, options, call),
    ),
    get userDataDir() {
      return surface.dataDirectory();
    },
    launch: launchStep(surface, step),
    activeWindow: () => handle(surface.shownWindow()),
    ...inputMembers(surface, step, 'context'),
    menu: menuOf('electron'),
    evaluate: evaluateStep('electron.evaluate'),
    windows: () => surface.openWindows().map(handle),
    waitForWindow: step({ name: 'electron.waitForWindow', timeout: windowTimeout }, async (call, trigger: () => Promise<void>, _options?: { readonly timeout?: number }) => {
      checkTrigger(trigger, 'electron.waitForWindow() takes the function that opens the window');
      return handle(await surface.waitForWindow(trigger, call));
    }),
    window: step(
      { name: 'electron.window', label: (which: WindowMatcher) => (typeof which === 'object' && which !== null ? JSON.stringify({ title: patternText(which.title), url: patternText(which.url) }) : ''), timeout: windowTimeout },
      async (call, which: WindowMatcher, _options?: { readonly timeout?: number }) => {
        checkWindowMatcher(which);
        return handle(await surface.findWindow(which, call));
      },
    ),
    waitForDownload: step({ name: 'context.waitForDownload', timeout: windowTimeout }, async (call, trigger: () => Promise<void>, _options?: { readonly timeout?: number }) => {
      checkTrigger(trigger, 'context.waitForDownload() takes the function that starts the download');
      const file = await surface.waitForDownload(trigger, call);
      return { path: file.path, suggestedFilename: file.suggestedFilename };
    }),
    // A step, so the harness records the registration as `context.onDialog`.
    onDialog: step({ name: 'context.onDialog' }, async (_call, handler: DialogHandler) => {
      if (handler !== 'accept' && handler !== 'dismiss' && typeof handler !== 'function') {
        throw new TestError('INVALID_ARGUMENT', "context.onDialog() takes 'accept', 'dismiss', or a function that answers the dialog");
      }
      const off = surface.onDialog(handler);
      return () => {
        off();
        return Promise.resolve();
      };
    }),
    locator: (selector) => selectorLocator(focused, selector, 'electron.locator()'),
  };
  const matchers = () => conditions.expectation(step);
  const members = { onDialog: electron.onDialog, waitForDownload: electron.waitForDownload };
  const app = {
    // A getter, read on each access.
    get userDataDir() {
      return surface.dataDirectory();
    },
    menu: menuOf('app'),
    evaluate: evaluateStep('app.evaluate'),
  };
  return { electron: expectable(electron, matchers), members: expectable(members, matchers), app };
}

/**
 * Whether a value is a window matcher's title or url pattern: a string, or a
 * RegExp from any realm (`vm`, another frame), whose source and flags the
 * lookup reads.
 */
function isPattern(value: unknown): value is string | RegExp {
  return typeof value === 'string' || types.isRegExp(value);
}

/** Refuses a trigger that is not a function. */
function checkTrigger(trigger: unknown, refusal: string): void {
  if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', refusal);
}

/** Refuses what `electron.window()` cannot match on. */
function checkWindowMatcher(which: unknown): void {
  if (typeof which !== 'object' || which === null) throw new TestError('INVALID_ARGUMENT', 'electron.window() takes { title } or { url }; electron.windows() lists every window');
  const { title, url } = which as WindowMatcher;
  if (title === undefined && url === undefined) throw new TestError('INVALID_ARGUMENT', 'electron.window() takes { title } or { url }; electron.windows() lists every window');
  // Anything else would read as an empty pattern and match every window.
  if (!(title === undefined || isPattern(title)) || !(url === undefined || isPattern(url))) throw new TestError('INVALID_ARGUMENT', 'electron.window() takes a string or a RegExp for title and url');
}

/** A pattern as a step's label shows it; nothing for a value that is none, which `electron.window()` then refuses. */
function patternText(value: unknown): string | undefined {
  return isPattern(value) ? String(value) : undefined;
}
