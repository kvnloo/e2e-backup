/**
 * What `context.browser` and every `screen` of a bidi target share: `url`,
 * `goto`, and `evaluate`, on the tab a call names. The browser's calls name
 * no screen, so they go to the shown tab; a screen's name that screen's tab.
 * Each screen adds `locator` and `frameLocator`, the engine's own queries on
 * it. Also the step helpers both build their members with.
 */

import {
  ConfigurationError,
  customLocator,
  isSecret,
  rejectUnknownOptions,
  resolveNavigationUrl,
  scopeScreen,
  TestError,
  validateJsonValue,
  type EngineApp,
  type EngineCall,
  type EngineStepFactory,
  type EngineStepOptions,
  type JsonValue,
  type LocatorExpression,
  type Screen,
} from '@e2e-dev/core/engine';
import { decodeEvaluation, evaluationDeclaration, localValue, pageFunctionSource } from './evaluation.ts';
import type { BidiBrowser, BidiScreenMembers, FrameScreen } from './fixtures.ts';
import type { BidiSurface } from './surface.ts';

export type PageMembers = Pick<BidiBrowser, 'url' | 'goto' | 'evaluate'>;

type GotoOptions = NonNullable<Parameters<BidiBrowser['goto']>[1]>;

/** The timeout a call's options name, for a step whose budget they may set. */
export function timeoutOption(options: unknown): number | undefined {
  return typeof options === 'object' && options !== null ? (options as { readonly timeout?: number }).timeout : undefined;
}

/**
 * A step whose budget is the harness's `fallback` (the test's for a
 * navigation, the assertion timeout for a matcher), or the `timeout` its
 * arguments name: core takes a step's own number or the action timeout, so
 * the two are two steps of one name.
 */
export function timedStep<Args extends unknown[], Result>(
  step: EngineStepFactory,
  options: Omit<EngineStepOptions<Args>, 'timeout'>,
  fallback: 'assertion' | 'test',
  timeoutOf: (...args: Args) => number | undefined,
  run: (call: EngineCall, ...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  const own = step({ ...options, timeout: timeoutOf }, run);
  const harness = step({ ...options, timeout: fallback }, run);
  return (...args) => (timeoutOf(...args) === undefined ? harness : own)(...args);
}

/** Resolves a URL a test wrote against the app's: relative to `app.url` on the run's port, refused for a scheme the harness refuses. */
export function urlResolver(app: EngineApp): (url: string) => string {
  const base = baseOf(app);
  return (url) => resolveNavigationUrl(url, base).url;
}

/** The app's base URL on the run's port: its declared path at `app.origin`. Undefined without one, which makes a relative URL `APP_URL_REQUIRED`. */
function baseOf(app: EngineApp): Parameters<typeof resolveNavigationUrl>[1] {
  const declared = app.declared.url;
  if (app.origin === undefined || declared === undefined) return undefined;
  // A URL without a scheme (`localhost:3000/app`) is read as the harness reads it: a host first.
  const written = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(declared) ? declared : `http://${declared}`;
  const pathname = URL.canParse(written) ? new URL(written).pathname : '/';
  // Joined, not resolved: a path of `//x` resolved against the origin would read as another host.
  const href = new URL(`${app.origin}${pathname}`).href;
  return { href, origin: app.origin, basePath: pathname };
}

function requireSelector(method: string, selector: unknown): string {
  if (typeof selector !== 'string' || selector.length === 0) throw new TestError('INVALID_LOCATOR', `${method}() requires a nonempty selector`);
  return selector;
}

/** The page members of `owner` (`browser`, or `screen`), which names them in their failures and steps. */
export function pageMembers(surface: BidiSurface, step: EngineStepFactory, resolveUrl: (url: string) => string, owner: 'browser' | 'screen'): PageMembers {
  return {
    goto: timedStep<[url: string, options?: GotoOptions], void>(
      step,
      { name: `${owner}.goto`, label: (url) => String(url) },
      'test',
      (_url, options) => timeoutOption(options),
      async (call, url, options) => {
        const api = `${owner}.goto`;
        rejectUnknownOptions(api, options, ['waitUntil', 'timeout']);
        const waitUntil = options?.waitUntil ?? 'load';
        if (waitUntil !== 'load' && waitUntil !== 'domcontentloaded') {
          throw new TestError('INVALID_ARGUMENT', `${api}({ waitUntil }) takes 'load' or 'domcontentloaded' on a bidi() target, not ${JSON.stringify(waitUntil)}`);
        }
        await surface.navigate(resolveUrl(url), waitUntil === 'load' ? 'complete' : 'interactive', call, api);
      },
    ),
    url: step({ name: `${owner}.url` }, async (call) => await surface.currentUrl(surface.tabFor(call), call)),
    evaluate: step({ name: `${owner}.evaluate` }, async (call, fn: string | ((arg?: never) => JsonValue | Promise<JsonValue>), arg?: JsonValue): Promise<JsonValue> => {
      const api = `${owner}.evaluate`;
      if (typeof fn !== 'string' && typeof fn !== 'function') throw new TestError('INVALID_ARGUMENT', `${api} takes a function or a string expression`);
      if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', `${api} cannot take a secret as its argument: fill it into a field with locator.fill`);
      const source = typeof fn === 'string' ? fn : pageFunctionSource(fn);
      validateJsonValue(arg, 'evaluate argument');
      const declaration = evaluationDeclaration(source, arg !== undefined);
      const report = await surface.evaluate(surface.tabFor(call), declaration, localValue(arg), call, api);
      return decodeEvaluation(report) as JsonValue;
    }) as PageMembers['evaluate'],
  };
}

/** `extend().screen`: the page members of one screen, on that screen's tab whichever one is shown, and its selector queries. */
export function screenMembers(surface: BidiSurface, screen: Screen, step: EngineStepFactory, resolveUrl: (url: string) => string): BidiScreenMembers {
  return {
    ...pageMembers(surface, step, resolveUrl, 'screen'),
    locator: (selector) => customLocator(screen, { kind: 'custom', type: 'selector', value: requireSelector('screen.locator', selector) }),
    frameLocator: (selector) => frameScreen(screen, [requireSelector('screen.frameLocator', selector)]),
  };
}

/**
 * The scope for the innermost of `frames` (outermost first). Every query and
 * both escape hatches compile through the same `frame` chain, so a `locator`
 * inside it resolves against the innermost document.
 */
function frameScreen(screen: Screen, frames: readonly string[]): FrameScreen {
  const wrap = (expression: LocatorExpression): LocatorExpression => frames.reduceRight<LocatorExpression>((source, selector) => ({ kind: 'custom', type: 'frame', value: selector, source }), expression);
  const scoped = scopeScreen(screen, (expression) => {
    const wrapped = wrap(expression);
    // `frames` is never empty, so the outermost part is a frame node.
    if (wrapped.kind !== 'custom') throw new TestError('INVALID_LOCATOR', 'frameLocator() requires a selector');
    return wrapped;
  });
  return Object.assign(scoped, {
    locator: (selector: string) => customLocator(scoped, { kind: 'custom', type: 'selector', value: requireSelector('locator', selector) }),
    frameLocator: (selector: string) => frameScreen(screen, [...frames, requireSelector('frameLocator', selector)]),
  });
}

/** Whether a value is a secret handle or holds one in an array or a plain object, at any depth. */
function holdsSecret(value: unknown, seen = new Set<unknown>()): boolean {
  if (isSecret(value)) return true;
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  return (Array.isArray(value) ? value : Object.values(value)).some((item) => holdsSecret(item, seen));
}
