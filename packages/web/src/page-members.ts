/**
 * What the deprecated `browser` and every `screen` share: `url` and
 * `evaluate`, on the tab a call names. The browser's calls name no screen,
 * so they go to the tab shown; a screen's name that screen's tab. Each
 * screen adds `locator` and `frameLocator`, the engine's own queries on it.
 * Also the step helpers both build their members with.
 */

import {
  ConfigurationError,
  customLocator,
  expectable,
  isSecret,
  keyLabel,
  rejectUnknownOptions,
  resolveNavigationUrl,
  scopeScreen,
  TestError,
  validateJsonValue,
  type EngineApp,
  type EngineCall,
  type EngineStepBudget,
  type EngineStepFactory,
  type Expectable,
  type JsonValue,
  type Locator,
  type LocatorExpression,
  type ScreenScope,
} from '@e2e-dev/core/engine';
import type { ActionOptions } from '@e2e-dev/core';
import type { Page } from 'playwright-core';
import { classifyInputError } from './actions.ts';
import { compileEvaluation, decodeEvaluation, pageFunctionSource } from './evaluation.ts';
import { pageExpectation } from './expectation.ts';
import { timeoutOption } from './operation-budget.ts';
import type { BrowserExpectation } from './browser.ts';
import type { FrameScreen, WebExtension, WebKeyboard, WebMouse, WebScreenMembers, WebTypeOptions } from './fixtures.ts';
import { frameNode, selectorNode } from './locators.ts';
import { pageScriptFailure, traverseHistory } from './support.ts';
import { pressCharacter, requireCharacterPress } from './press-character.ts';
import type { PlaywrightSurface } from './surface.ts';
import type { TabTarget } from './tab-target.ts';

/** The event a navigation waits for. */
export type NavigationEvent = 'load' | 'domcontentloaded' | 'networkidle';

/** What the deprecated `browser.goto` takes beside the URL. */
export interface GotoOptions {
  waitUntil?: NavigationEvent;
  timeout?: number;
}

export type PageMembers = Pick<WebScreenMembers, 'url' | 'evaluate'>;

/** Resolves a URL a test wrote against the app's: relative to `app.url` on the run's port, refused for a scheme or a file the harness refuses. */
export function urlResolver(app: EngineApp): (url: string) => string {
  return (url) => resolveNavigationUrl(url, app.base).url;
}

function requireSelector(method: string, selector: unknown): string {
  if (typeof selector !== 'string' || selector.length === 0) {
    throw new TestError('INVALID_LOCATOR', `${method}() requires a nonempty selector`);
  }
  return selector;
}

/** The page members of `owner` (the deprecated `browser`, or `screen`), which names them in their failures and steps. */
export function pageMembers(surface: PlaywrightSurface, step: EngineStepFactory, owner: 'browser' | 'screen'): PageMembers {
  const evaluate = step({ name: `${owner}.evaluate` }, async (call, fn: string | ((arg?: never) => JsonValue | Promise<JsonValue>), arg?: JsonValue): Promise<JsonValue> => {
    const source = typeof fn === 'string' ? fn : pageFunctionSource(fn);
    validateJsonValue(arg, 'evaluate argument');
    const compiled = compileEvaluation(source, arg !== undefined);
    // JSON safety is checked above; Playwright's recursive argument type cannot expand JsonValue.
    const input: unknown = arg;
    // A handle, not a value: the boundary resolves to a string, which Playwright
    // keeps out of its in-page serializer when it is taken back from a handle.
    const report = await surface.guard(call, 'evaluate', (operation) => surface.onTab(operation, async ({ page }) => {
      try {
        const handle = await page.evaluateHandle(compiled, input);
        try {
          return await handle.jsonValue();
        } finally {
          await handle.dispose().catch(() => undefined);
        }
      } catch (cause) {
        throw (await pageScriptFailure(page, cause, 'evaluate', operation.timeoutMs)) ?? cause;
      }
    }));
    return decodeEvaluation(report) as JsonValue;
  });
  return {
    url: step({ name: `${owner}.url` }, (call) => surface.guard(call, 'url', (operation) => surface.onTab(operation, async ({ page }) => page.url()))),
    evaluate: evaluate as PageMembers['evaluate'],
  };
}

/**
 * A navigation of the tab the call names to an allowed URL, recorded as
 * `name`: `screen.navigate`, and the deprecated `browser.goto`.
 * Only the latter accepts `waitUntil`.
 */
export function navigation(surface: PlaywrightSurface, step: EngineStepFactory, name: string) {
  // Options of any type: core passes `screen.navigate` whatever the test gave it.
  return step<[url: string, options?: unknown], void>(
    { name, label: (url) => String(url), opens: true, browserUrl: (url) => url, timeout: (_url, options) => timeoutOption(options) ?? 'lifecycle' },
    async (call, url, options) => {
      if (typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', `${name} takes the URL to open, as a string`);
      if (options !== undefined && (typeof options !== 'object' || options === null)) throw new TestError('INVALID_ARGUMENT', `${name} options must be a plain object`);
      if (name !== 'browser.goto') {
        rejectUnknownOptions(name, options, ['timeout']);
        return surface.navigate({ url }, call);
      }
      rejectUnknownOptions(name, options, ['waitUntil', 'timeout']);
      const wanted = (options !== undefined && 'waitUntil' in options ? options.waitUntil : undefined) ?? 'load';
      const waitUntil = NAVIGATION_EVENTS.find((event) => event === wanted);
      if (waitUntil === undefined) {
        throw new TestError('INVALID_ARGUMENT', `${name}({ waitUntil }) takes ${NAVIGATION_EVENTS.map((event) => `'${event}'`).join(', ')}, not ${JSON.stringify(wanted)}`);
      }
      await surface.navigate({ url }, call, waitUntil);
    },
  );
}

const NAVIGATION_EVENTS: readonly NavigationEvent[] = ['load', 'domcontentloaded', 'networkidle'];

/**
 * A history step of the tab `owner`'s calls name (the shown one for
 * `context`, its own for a screen): `budget`, the lifecycle timeout unless
 * given, unless its options name one.
 */
export function historyStep(surface: PlaywrightSurface, step: EngineStepFactory, name: string, run: (page: Page, call: EngineCall) => Promise<unknown>, budget: 'lifecycle' | 'action' = 'lifecycle') {
  // Through `acted`, as `back` is: a traced run keeps the screen the navigation led to.
  return step<[options?: ActionOptions], void>({ name, timeout: (options) => timeoutOption(options) ?? budget }, async (call, options) => {
    rejectUnknownOptions(name, options, ['timeout']);
    await surface.acted(call, surface.guard(call, 'navigation', (operation) => surface.navigating(operation, (page) => run(page, operation))));
  });
}

/** Typing with a delay between keys, which asks for time on top of the action. */
function paced(options: unknown): boolean {
  const delay = typeof options === 'object' && options !== null ? (options as { readonly delay?: unknown }).delay : undefined;
  return typeof delay === 'number' && Number.isFinite(delay) && delay > 0;
}

/**
 * Types `text`, a character at a time when paced, so a call whose signal
 * aborts stops between characters instead of typing the rest. Playwright's
 * own paced `type` cannot be cancelled once it starts.
 */
export async function typeText(page: Pick<Page, 'keyboard'>, text: string, delay: number, signal: AbortSignal): Promise<void> {
  if (delay === 0) return page.keyboard.type(text);
  for (const character of text) {
    signal.throwIfAborted();
    await page.keyboard.type(character, { delay });
  }
}

/**
 * Sends one key, refusing a name Playwright has no key for as the test's
 * mistake, not the engine's. Playwright reports one only as `Unknown key:`
 * in a plain error.
 */
async function sendKey(api: string, send: () => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (cause) {
    if (cause instanceof Error && UNKNOWN_KEY_PATTERN.test(cause.message)) {
      throw new TestError('INVALID_ARGUMENT', `${api}: ${cause.message.replace(/^.*?(Unknown key:)/s, '$1')}; name a key such as "Enter", "Digit5", or "ControlOrMeta+KeyA"`, { cause });
    }
    throw cause;
  }
}

const UNKNOWN_KEY_PATTERN = /Unknown key: /;

/** How one input step of a tab is recorded and checked, and what it sends. */
interface TabInput<Args extends unknown[]> {
  readonly label?: (...args: Args) => string;
  readonly timeout?: (...args: Args) => EngineStepBudget | undefined;
  /** Refuses arguments before anything reaches the page, so the refusal is not read as an input failure. */
  readonly check?: (...args: Args) => void;
  /** Sends the input to `tab`; `signal` is the operation's, which a send that opens a channel of its own checks between steps. */
  readonly send: (tab: TabTarget, signal: AbortSignal, ...args: Args) => Promise<void>;
}

/**
 * The keyboard and the mouse of one tab, on that tab whichever one is shown:
 * Playwright's own, so every key name it has works, and a character no US
 * key types is pressed as the locator's `press` presses it. Each input
 * leaves the trace the screen it led to.
 */
function tabInput(surface: PlaywrightSurface, step: EngineStepFactory): { readonly keyboard: WebKeyboard; readonly mouse: WebMouse } {
  const input = <Args extends unknown[]>(name: string, { label, timeout, check, send }: TabInput<Args>) =>
    step<Args, void>({ name: `screen.${name}`, ...(label === undefined ? {} : { label }), ...(timeout === undefined ? {} : { timeout }) }, async (call, ...args) => {
      check?.(...args);
      await surface.acted(call, surface.guard(call, name, (operation) => surface.onTab(operation, (tab) => send(tab, operation.signal, ...args)), classifyInputError));
    });
  const plainText = (value: unknown, method: string): void => {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', `screen.keyboard.${method} cannot take a secret: fill it into a field with locator.fill`);
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `screen.keyboard.${method} takes a string`);
  };
  const charsLabel = (value: unknown): string => `${typeof value === 'string' ? [...value].length : 0} chars`;
  return {
    keyboard: {
      press: input<[key: string, options?: ActionOptions]>('keyboard.press', {
        label: keyLabel,
        timeout: (_key, options) => timeoutOption(options),
        check: (key, options) => {
          plainText(key, 'press');
          rejectUnknownOptions('screen.keyboard.press', options, ['timeout']);
        },
        send: (tab, signal, key) => {
          const character = requireCharacterPress(key, surface.browserName);
          if (character !== undefined) return pressCharacter(tab.page, character, tab.checkpoint(signal, 'keyboard.press'));
          return sendKey('screen.keyboard.press', () => tab.page.keyboard.press(key));
        },
      }),
      down: input<[key: string]>('keyboard.down', { label: keyLabel, check: (key) => plainText(key, 'down'), send: ({ page }, _signal, key) => sendKey('screen.keyboard.down', () => page.keyboard.down(key)) }),
      up: input<[key: string]>('keyboard.up', { label: keyLabel, check: (key) => plainText(key, 'up'), send: ({ page }, _signal, key) => sendKey('screen.keyboard.up', () => page.keyboard.up(key)) }),
      type: input<[text: string, options?: WebTypeOptions]>('keyboard.type', {
        label: charsLabel,
        // A delay per character can outlast the action timeout: paced typing gets the test's.
        timeout: (_text, options) => timeoutOption(options) ?? (paced(options) ? 'test' : 'action'),
        check: (text, options) => {
          plainText(text, 'type');
          rejectUnknownOptions('screen.keyboard.type', options, ['delay', 'timeout']);
          const delay = options?.delay ?? 0;
          if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) throw new TestError('INVALID_ARGUMENT', 'screen.keyboard.type({ delay }) takes a number of milliseconds');
        },
        send: ({ page }, signal, text, options) => typeText(page, text, options?.delay ?? 0, signal),
      }),
      insertText: input<[text: string]>('keyboard.insertText', { label: charsLabel, check: (text) => plainText(text, 'insertText'), send: ({ page }, _signal, text) => page.keyboard.insertText(text) }),
    },
    mouse: {
      move: input<[x: number, y: number]>('mouse.move', { send: ({ page }, _signal, x, y) => page.mouse.move(x, y) }),
      wheel: input<[deltaX: number, deltaY: number]>('mouse.wheel', { send: ({ page }, _signal, deltaX, deltaY) => page.mouse.wheel(deltaX, deltaY) }),
      down: input<[]>('mouse.down', { send: ({ page }) => page.mouse.down() }),
      up: input<[]>('mouse.up', { send: ({ page }) => page.mouse.up() }),
    },
  };
}

/**
 * What `extend()` gives each screen: its members, with `navigate`, `back`, and `waitForURL`, its keyboard (Playwright's,
 * so every key name it has works), and `expect(screen)`'s `toHaveURL`,
 * `toHaveTitle`, and `toHaveClass` on its own tab.
 */
export function screenHooks(surface: PlaywrightSurface, waitForURL: (step: EngineStepFactory) => WebScreenMembers['waitForURL'], resolveUrl: (url: string) => string): Pick<WebExtension, 'screen' | 'keyboard'> {
  return {
    screen: (screen, _info, step) => {
      const expectation = pageExpectation(step, {
        screen,
        url: (call) => surface.guard(call, 'url', (operation) => surface.onTab(operation, async ({ page }) => page.url())),
        title: (call) => surface.guard(call, 'title', (operation) => surface.onTab(operation, ({ page }) => page.title())),
        baseHref: () => resolveUrl(''),
      });
      const members: Omit<WebScreenMembers, 'keyboard' | keyof Expectable<BrowserExpectation>> = {
        ...screenMembers(surface, screen, step),
        navigate: navigation(surface, step, 'screen.navigate'),
        back: historyStep(surface, step, 'screen.back', (page, call) => traverseHistory(page, 'back', surface.browserName, call), 'action'),
        waitForURL: waitForURL(step),
      };
      return expectable<Record<string, unknown>, BrowserExpectation>({ ...members }, () => expectation(false));
    },
    keyboard: (_core, _info, step) => tabInput(surface, step).keyboard,
  };
}

/** The page members of one screen, on that screen's tab whichever one is shown: its page calls, `reload` and `forward`, mouse, and selector queries. */
export function screenMembers(surface: PlaywrightSurface, screen: ScreenScope, step: EngineStepFactory): Omit<WebScreenMembers, 'keyboard' | 'navigate' | 'back' | 'waitForURL' | keyof Expectable<BrowserExpectation>> {
  return {
    ...pageMembers(surface, step, 'screen'),
    reload: historyStep(surface, step, 'screen.reload', (page, call) => page.reload({ waitUntil: 'load', timeout: call.timeoutMs })),
    forward: historyStep(surface, step, 'screen.forward', (page, call) => traverseHistory(page, 'forward', surface.browserName, call)),
    mouse: tabInput(surface, step).mouse,
    locator(selector: string, options?: { within?: Locator }) {
      const valid = requireSelector('screen.locator', selector);
      rejectUnknownOptions('screen.locator', options, ['within'], 'INVALID_LOCATOR');
      return customLocator(screen, selectorNode(valid), { within: options?.within, api: 'screen.locator({ within })' });
    },
    frameLocator: (selector) => frameScreen(screen, [requireSelector('screen.frameLocator', selector)]),
  };
}

/**
 * The scope for the innermost of `frames` (outermost first). Every query and
 * both escape hatches compile through the same `frame` chain, so a `locator`
 * inside it resolves against the innermost document.
 */
function frameScreen(screen: ScreenScope, frames: readonly [string, ...string[]]): FrameScreen {
  const [outermost, ...inner] = frames;
  const wrapInner = (expression: LocatorExpression): LocatorExpression => inner.reduceRight<LocatorExpression>((source, selector) => frameNode(selector, source), expression);
  const scoped = scopeScreen(screen, (expression) => frameNode(outermost, wrapInner(expression)));
  return Object.assign(scoped, {
    // TypeScript allows no second argument, but JavaScript and `run_code` can pass one: refuse it rather than drop a `within`.
    locator: (selector: string, options?: unknown) => {
      if (options !== undefined) {
        throw new TestError(
          'INVALID_LOCATOR',
          'locator() on a frameLocator takes no options; to run a selector inside a locator in the frame, use screen.locator(selector, { within })',
        );
      }
      return customLocator(scoped, selectorNode(requireSelector('locator', selector)));
    },
    frameLocator: (selector: string) => frameScreen(screen, [...frames, requireSelector('frameLocator', selector)]),
  });
}
