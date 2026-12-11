/**
 * What this engine adds to each `screen` of a `context`: the window's own
 * URL and a wait for it, a CSS locator in it, code run in its page, its
 * reload, and its mouse.
 * Its keys are `extend().keyboard`'s. The harness makes one set per screen,
 * with a step builder whose calls name that window, and copies them onto
 * the core screen.
 */

import { ConfigurationError, expectable, type EngineStepFactory, type Expectable, type ScreenScope } from '@e2e-dev/core/engine';
import type { WindowConditions } from './expectation.ts';
import { holdsSecret, selectorLocator, timeoutOption } from './fixture-arguments.ts';
import type { ElectronExpectation, ElectronScreen } from './fixtures.ts';
import { inputMembers } from './input-members.ts';
import type { ElectronSurface } from './surface.ts';

/** What `ElectronScreen` has beside the core screen. */
export type ElectronScreenMembers = Pick<ElectronScreen, 'url' | 'waitForURL' | 'locator' | 'evaluate' | 'reload' | 'keyboard' | 'mouse' | keyof Expectable<ElectronExpectation>>;

/** Each member reads or acts on the screen's own window, which needs the app running: `app.open()` it first. */
export function createScreenMembers(surface: ElectronSurface, screen: ScreenScope, step: EngineStepFactory, conditions: WindowConditions): Omit<ElectronScreenMembers, 'keyboard'> {
  // Read per call, by the screen the call names: the first window is another one after a relaunch.
  const evaluate = step({ name: 'screen.evaluate' }, async (call, fn: (arg: unknown) => unknown, arg: unknown) => {
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'screen.evaluate cannot take a secret as its argument: fill it into a field with locator.fill');
    return await surface.evaluateInWindow(surface.screenWindow(call.screenId), fn, arg, call, 'screen.evaluate');
  });
  const members: Omit<ElectronScreenMembers, 'keyboard' | keyof Expectable<ElectronExpectation>> = {
    mouse: inputMembers(surface, step, 'screen').mouse,
    url: step({ name: 'screen.url' }, async (call) => surface.screenWindow(call.screenId).page.url()),
    waitForURL: step(
      { name: 'screen.waitForURL', verifies: true, label: (url: string | RegExp) => String(url), timeout: (_url, options?: { readonly timeout?: number }) => timeoutOption(options) ?? 'assertion' },
      (call, url: string | RegExp, options?: { readonly timeout?: number }) => conditions.waitForURL('screen.waitForURL', url, options, call),
    ),
    locator: (selector) => selectorLocator(screen, selector, 'screen.locator()'),
    evaluate: <R, A>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R> => evaluate(fn as (arg: unknown) => unknown, arg) as Promise<R>,
    reload: step({ name: 'screen.reload' }, async (call) => surface.reloadWindow(surface.screenWindow(call.screenId), call, 'screen.reload')),
  };
  // The matchers' steps name this screen, so they read its own window.
  return expectable<typeof members, ElectronExpectation>(members, () => conditions.expectation(step));
}
