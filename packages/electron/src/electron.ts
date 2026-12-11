/**
 * What an `electron()` target adds to `context`, flat, and the deprecated
 * `electron` fixture: what a test asks of the Electron app itself rather
 * than of a control in a window. Each call is recorded as an
 * `electron.<method>` step bounded by the action timeout unless it says
 * otherwise. A call that reads or acts on the running app launches it
 * first when the test has not; `userDataDir`, `onDialog`, and the launch
 * options are set up before it.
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
import { checkWaitForURL, WindowConditions } from './expectation.ts';
import { holdsSecret, selectorLocator, timeoutOption } from './fixture-arguments.ts';
import type { Electron, ElectronContextMembers, ElectronExpectation, ElectronExtension, ElectronMainModule, ElectronMetadata, ElectronWindow, WindowMatcher } from './fixtures.ts';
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
  const { electron, members } = createElectron(surface, step, focused);
  return {
    context: members,
    metadata: electronMetadata(surface),
    aliases: { electron },
    screen: (screen, _info, screenStep) => createScreenMembers(surface, screen, screenStep),
    keyboard: (_core, _info, screenStep) => inputMembers(surface, screenStep, 'screen').keyboard,
    restart: launchStep(surface, step, 'context.restart'),
  };
}

/**
 * A fresh launch with arguments and variables of the test's own added to
 * the target's: `context.restart(options)`, and the deprecated
 * `electron.launch()`.
 */
function launchStep(surface: ElectronSurface, step: EngineStepFactory, name: 'electron.launch' | 'context.restart'): (options?: unknown) => Promise<void> {
  return step({ name, timeout: (options?: unknown) => timeoutOption(options) ?? 'lifecycle' }, async (call, options?: unknown) => {
    // A secret would reach the app's command line or environment, where any process can read it.
    if (holdsSecret(options)) throw new ConfigurationError('POLICY_DENIED', `${name}() cannot take a secret in its arguments or variables`);
    // No options keep what an earlier call added, as `context.restart()` does.
    await surface.launchWith(options === undefined ? undefined : checkLaunchOptions(options, surface.root, name), call);
  });
}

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

/**
 * The `Electron` members kept on the deprecated `electron` only: screens,
 * `screen.locator()`, `screen.keyboard`, `screen.mouse`, and
 * `context.restart(options)` replace them on `context`.
 */
const ALIAS_ONLY = ['activeWindow', 'windows', 'window', 'waitForWindow', 'locator', 'keyboard', 'mouse', 'launch'] as const satisfies readonly (keyof Electron)[];

/** The members flat on `context` and the deprecated `electron`, over one surface; `context` leaves out what only the alias keeps. */
function createElectron(surface: ElectronSurface, step: EngineStepFactory, focused: ScreenScope): { readonly electron: Electron; readonly members: ElectronContextMembers } {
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
  const evaluate = step({ name: 'context.evaluate', launches: true }, async (call, fn: (electron: ElectronMainModule, arg: unknown) => unknown, arg: unknown) => {
    // A secret handle would reach the main process as its name and purpose, never its value: refused, as every JSON sink refuses one.
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'context.evaluate cannot take a secret as its argument: resolve the value in the test and pass a string, or keep it out of the main process');
    return await surface.evaluate(fn, arg, call);
  });
  const electron: Omit<Electron, keyof Expectable<ElectronExpectation>> = {
    waitForURL: step({ name: 'context.waitForURL', verifies: true, launches: true, label: (url: string | RegExp) => String(url), check: (url: string | RegExp, options?: { readonly timeout?: number }) => checkWaitForURL(url, options), timeout: (_url, options?: { readonly timeout?: number }) => timeoutOption(options) ?? 'assertion' }, (call, url: string | RegExp, options?: { readonly timeout?: number }) =>
      conditions.waitForURL(url, options, call),
    ),
    get userDataDir() {
      return surface.dataDirectory();
    },
    launch: launchStep(surface, step, 'electron.launch'),
    activeWindow: () => handle(surface.shownWindow()),
    ...inputMembers(surface, step, 'context'),
    menu: {
      items: step({ name: 'context.menu.items', launches: true }, (call) => surface.menuItems(call)),
      click: step(
        { name: 'context.menu.click', launches: true, label: (path: readonly (string | RegExp)[]) => (Array.isArray(path) ? path.map(String).join(' > ') : ''), timeout: (_path, options?: { readonly timeout?: number }) => timeoutOption(options) },
        async (call, path: readonly (string | RegExp)[], _options?: { readonly timeout?: number }) => {
          // `Array.from` reads a hole as undefined, which `every` would skip.
          if (!Array.isArray(path) || path.length === 0 || !Array.from(path).every(isPattern)) {
            throw new TestError('INVALID_ARGUMENT', "context.menu.click() takes the item's path from the menu bar down, a string or a RegExp per level: ['File', 'Save']");
          }
          await surface.clickMenu(path, call);
        },
      ),
    },
    evaluate: <R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg?: A): Promise<R> => evaluate(fn as (electron: ElectronMainModule, arg: unknown) => unknown, arg) as Promise<R>,
    windows: () => surface.openWindows().map(handle),
    waitForWindow: step({ name: 'electron.waitForWindow', launches: true, timeout: windowTimeout, check: (trigger: () => Promise<void>) => checkTrigger(trigger, 'electron.waitForWindow() takes the function that opens the window') }, async (call, trigger: () => Promise<void>, _options?: { readonly timeout?: number }) =>
      handle(await surface.waitForWindow(trigger, call)),
    ),
    window: step(
      { name: 'electron.window', launches: true, label: (which: WindowMatcher) => (typeof which === 'object' && which !== null ? JSON.stringify({ title: patternText(which.title), url: patternText(which.url) }) : ''), timeout: windowTimeout, check: checkWindowMatcher },
      async (call, which: WindowMatcher, _options?: { readonly timeout?: number }) => handle(await surface.findWindow(which, call)),
    ),
    waitForDownload: step({
      name: 'context.waitForDownload', launches: true, timeout: windowTimeout,
      check: (trigger: () => Promise<void>) => checkTrigger(trigger, 'context.waitForDownload() takes the function that starts the download'),
    }, async (call, trigger: () => Promise<void>, _options?: { readonly timeout?: number }) => {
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
  // Copied by descriptor, so `userDataDir` stays a getter read on each access.
  const descriptors: Record<PropertyKey, PropertyDescriptor> = Object.getOwnPropertyDescriptors(electron);
  for (const key of ALIAS_ONLY) delete descriptors[key];
  const members = Object.defineProperties({}, descriptors) as Omit<ElectronContextMembers, keyof Expectable<ElectronExpectation>>;
  const matchers = () => conditions.expectation(step);
  return { electron: expectable(electron, matchers), members: expectable(members, matchers) };
}

/**
 * Whether a value is a window matcher's title or url pattern: a string, or a
 * RegExp from any realm (`vm`, another frame), whose source and flags the
 * lookup reads.
 */
function isPattern(value: unknown): value is string | RegExp {
  return typeof value === 'string' || types.isRegExp(value);
}

/** Refuses a trigger that is not a function, before the step launches the app. */
function checkTrigger(trigger: unknown, refusal: string): void {
  if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', refusal);
}

/** Refuses what `electron.window()` cannot match on, before the step launches the app. */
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
