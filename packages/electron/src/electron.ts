/**
 * `context.electron`: what a test asks of the Electron app itself rather
 * than of a control in a window. Each call is recorded as an
 * `electron.<method>` step bounded by the action timeout unless it says
 * otherwise.
 */

import { types } from 'node:util';
import {
  ConfigurationError,
  expectable,
  isSecret,
  TestError,
  type EngineCall,
  type EngineExtension,
  type EngineStepFactory,
  type Expectable,
  type Screen,
} from '@e2e-dev/core/engine';
import { typeKeys } from './actions.ts';
import { hasKey, type MouseButton } from './cdp/input.ts';
import type { DialogHandler } from './dialogs.ts';
import { unsupported } from './errors.ts';
import { WindowConditions } from './expectation.ts';
import { holdsSecret, selectorLocator, timedStep, timeoutOption } from './fixture-arguments.ts';
import type { Electron, ElectronContextMembers, ElectronExpectation, ElectronLaunchOptions, ElectronMainModule, ElectronWindow, WindowMatcher } from './fixtures.ts';
import { checkLaunchOptions } from './options.ts';
import { createScreenMembers } from './screen-members.ts';
import type { ElectronSurface } from './surface.ts';
import type { AppWindow } from './windows.ts';

/**
 * What an `electron()` target adds over a handle: `context.electron`, and
 * each screen's own members. `step` records each call as a step of the
 * attempt, within its budget; a call that names no screen goes to the
 * shown window, as `focused` does.
 */
export function electronExtension(surface: ElectronSurface, step: EngineStepFactory, focused: Screen): EngineExtension<ElectronContextMembers> {
  return {
    context: { electron: createElectron(surface, step, focused) },
    screen: (screen, _info, screenStep) => createScreenMembers(surface, screen, screenStep),
  };
}

/**
 * The window conditions every `context.electron` over one surface shares,
 * however many times the engine's `extend` builds one. Window handles are
 * not shared: each records its calls as steps of the `extend` that made it,
 * so they are kept per `context.electron`.
 */
const sharedConditions = new WeakMap<ElectronSurface, WindowConditions>();

function conditionsOf(surface: ElectronSurface): WindowConditions {
  let conditions = sharedConditions.get(surface);
  if (conditions === undefined) sharedConditions.set(surface, (conditions = new WindowConditions(surface)));
  return conditions;
}

function createElectron(surface: ElectronSurface, step: EngineStepFactory, focused: Screen): Electron {
  const conditions = conditionsOf(surface);
  /** One handle per window, so a window is one object in this `context.electron`. */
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
  const mouseButton = (options: { readonly button?: MouseButton } | undefined): MouseButton => {
    const chosen = options?.button ?? 'left';
    if (chosen !== 'left' && chosen !== 'right' && chosen !== 'middle') throw new TestError('INVALID_ARGUMENT', "electron.mouse takes { button: 'left' | 'right' | 'middle' }");
    return chosen;
  };
  const numbers = (call: string, ...values: readonly unknown[]): void => {
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new TestError('INVALID_ARGUMENT', `electron.mouse.${call} takes two numbers`);
  };
  const plainText = (value: unknown, method: string): string => {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', `electron.keyboard.${method} cannot take a secret: fill it into a field with locator.fill`);
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `electron.keyboard.${method} takes a string`);
    return value;
  };
  const keyLabel = (key: unknown): string => String(key);
  const charsLabel = (value: unknown): string => `${typeof value === 'string' ? [...value].length : 0} chars`;
  const holdKey = (direction: 'down' | 'up') =>
    step({ name: `electron.keyboard.${direction}`, label: keyLabel }, async (call, key: string) => {
      const name = plainText(key, direction);
      if (!hasKey(name)) throw unsupported(`the keyboard has no key ${JSON.stringify(name)}: name a key such as "Shift" or "Enter", or a character of a US keyboard`);
      await surface.input(`keyboard.${direction}`, (window, budget) => budget.send(() => window.page.keyboard[direction](name)), call);
    });
  const windowTimeout = (_trigger: unknown, options?: { readonly timeout?: number }): unknown => timeoutOption(options);
  const evaluate = step({ name: 'electron.evaluate' }, async (call, fn: (electron: ElectronMainModule, arg: unknown) => unknown, arg: unknown) => {
    // A secret handle would reach the main process as its name and purpose, never its value: refused, as every JSON sink refuses one.
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'electron.evaluate cannot take a secret as its argument: resolve the value in the test and pass a string, or keep it out of the main process');
    return await surface.evaluate(fn, arg, call);
  });
  const electron: Omit<Electron, keyof Expectable<ElectronExpectation>> = {
    waitForURL: timedStep(step, { name: 'electron.waitForURL', verifies: true, label: (url: string | RegExp) => String(url) }, 'assertion', (_url, options?: { readonly timeout?: number }) => timeoutOption(options), (call, url: string | RegExp, options?: { readonly timeout?: number }) =>
      conditions.waitForURL(url, options, call),
    ),
    get userDataDir() {
      return surface.dataDirectory();
    },
    launch: timedStep(step, { name: 'electron.launch' }, 'test', (options?: ElectronLaunchOptions) => timeoutOption(options), async (call, options?: ElectronLaunchOptions) => {
      // A secret would reach the app's command line or environment, where any process can read it.
      if (holdsSecret(options)) throw new ConfigurationError('POLICY_DENIED', 'electron.launch() cannot take a secret in its arguments or variables');
      const extra = checkLaunchOptions(options, surface.root);
      await surface.launchWith(extra, call);
    }),
    activeWindow: () => handle(surface.shownWindow()),
    keyboard: {
      press: step({ name: 'electron.keyboard.press', label: keyLabel }, async (call, key: string) => surface.pressKey(plainText(key, 'press'), call)),
      down: holdKey('down'),
      up: holdKey('up'),
      type: (() => {
        const run = async (call: EngineCall, value: string, options?: { readonly delay?: number }): Promise<void> => {
          const delay = options?.delay ?? 0;
          if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) throw new TestError('INVALID_ARGUMENT', 'electron.keyboard.type({ delay }) takes a number of milliseconds');
          const typed = plainText(value, 'type');
          await surface.input('keyboard.type', (window, budget) => typeKeys(window, typed, delay, budget), call);
        };
        // Typing with a delay takes the time its delays ask, which no action timeout knows of: it owns its deadline.
        const label = (value: string, _options?: { readonly delay?: number }): string => charsLabel(value);
        const paced = step({ name: 'electron.keyboard.type', label }, run);
        const delayed = step({ name: 'electron.keyboard.type', label, timeout: false }, run);
        return (value: string, options?: { readonly delay?: number }) => ((options?.delay ?? 0) === 0 ? paced : delayed)(value, options);
      })(),
      insertText: step({ name: 'electron.keyboard.insertText', label: charsLabel }, async (call, value: string) => {
        const inserted = plainText(value, 'insertText');
        await surface.input('keyboard.insertText', (window, budget) => budget.send(() => window.page.keyboard.insertText(inserted)), call);
      }),
    },
    mouse: {
      move: step({ name: 'electron.mouse.move' }, async (call, x: number, y: number) => {
        numbers('move(x, y)', x, y);
        await surface.input('mouse.move', (window, budget) => budget.send(() => window.page.mouse.move(x, y)), call);
      }),
      down: step({ name: 'electron.mouse.down' }, async (call, options?: { readonly button?: MouseButton }) => {
        const pressed = mouseButton(options);
        await surface.input('mouse.down', (window, budget) => budget.send(() => window.page.mouse.down(pressed)), call);
      }),
      up: step({ name: 'electron.mouse.up' }, async (call, options?: { readonly button?: MouseButton }) => {
        const released = mouseButton(options);
        await surface.input('mouse.up', (window, budget) => budget.send(() => window.page.mouse.up(released)), call);
      }),
      wheel: step({ name: 'electron.mouse.wheel' }, async (call, deltaX: number, deltaY: number) => {
        numbers('wheel(deltaX, deltaY)', deltaX, deltaY);
        await surface.input('mouse.wheel', (window, budget) => budget.send(() => window.page.mouse.wheel(deltaX, deltaY)), call);
      }),
    },
    evaluate: <R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg?: A): Promise<R> => evaluate(fn as (electron: ElectronMainModule, arg: unknown) => unknown, arg) as Promise<R>,
    windows: () => surface.openWindows().map(handle),
    waitForWindow: timedStep(step, { name: 'electron.waitForWindow' }, 'action', windowTimeout, async (call, trigger: () => Promise<void>, _options?: { readonly timeout?: number }) => {
      if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'electron.waitForWindow() takes the function that opens the window');
      return handle(await surface.waitForWindow(trigger, call));
    }),
    window: timedStep(
      step,
      { name: 'electron.window', label: (which: WindowMatcher) => (typeof which === 'object' && which !== null ? JSON.stringify({ title: patternText(which.title), url: patternText(which.url) }) : '') },
      'action',
      windowTimeout,
      async (call, which: WindowMatcher, _options?: { readonly timeout?: number }) => {
        if (typeof which !== 'object' || which === null || (which.title === undefined && which.url === undefined)) {
          throw new TestError('INVALID_ARGUMENT', 'electron.window() takes { title } or { url }; electron.windows() lists every window');
        }
        // Anything else would read as an empty pattern and match every window.
        if (!(which.title === undefined || isPattern(which.title)) || !(which.url === undefined || isPattern(which.url))) throw new TestError('INVALID_ARGUMENT', 'electron.window() takes a string or a RegExp for title and url');
        return handle(await surface.findWindow(which, call));
      },
    ),
    waitForDownload: timedStep(step, { name: 'electron.waitForDownload' }, 'action', windowTimeout, async (call, trigger: () => Promise<void>, _options?: { readonly timeout?: number }) => {
      if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'electron.waitForDownload() takes the function that starts the download');
      const file = await surface.waitForDownload(trigger, call);
      return { path: file.path, absolutePath: file.path, suggestedFilename: file.suggestedFilename };
    }),
    // A step, so the harness records the registration as `electron.onDialog`.
    onDialog: step({ name: 'electron.onDialog' }, async (_call, handler: DialogHandler) => {
      if (handler !== 'accept' && handler !== 'dismiss' && typeof handler !== 'function') {
        throw new TestError('INVALID_ARGUMENT', "electron.onDialog() takes 'accept', 'dismiss', or a function that answers the dialog");
      }
      const off = surface.onDialog(handler);
      return () => {
        off();
        return Promise.resolve();
      };
    }),
    locator: (selector) => selectorLocator(focused, selector, 'electron.locator()'),
  };
  return expectable(electron, () => conditions.expectation(step));
}

/**
 * Whether a value is a window matcher's title or url pattern: a string, or a
 * RegExp from any realm (`vm`, another frame), whose source and flags the
 * lookup reads.
 */
function isPattern(value: unknown): value is string | RegExp {
  return typeof value === 'string' || types.isRegExp(value);
}

/** A pattern as a step's label shows it; nothing for a value that is none, which `electron.window()` then refuses. */
function patternText(value: unknown): string | undefined {
  return isPattern(value) ? String(value) : undefined;
}
