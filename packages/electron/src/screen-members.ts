/**
 * What this engine adds to each `screen` of a `context`: the window's own
 * URL, a CSS locator in it, code run in its page, its reload, and its mouse.
 * Its keys are `extend().keyboard`'s. The harness makes one set per screen,
 * with a step builder whose calls name that window, and copies them onto
 * the core screen.
 */

import { ConfigurationError, type EngineStepFactory, type ScreenScope } from '@e2e-dev/core/engine';
import { holdsSecret, selectorLocator } from './fixture-arguments.ts';
import type { ElectronScreen } from './fixtures.ts';
import { inputMembers } from './input-members.ts';
import type { ElectronSurface } from './surface.ts';

/** What `ElectronScreen` has beside the core screen. */
export type ElectronScreenMembers = Pick<ElectronScreen, 'url' | 'locator' | 'evaluate' | 'reload' | 'keyboard' | 'mouse'>;

/** Each member that reads or acts on the window launches the app first when the test has not, as the core screen's do. */
export function createScreenMembers(surface: ElectronSurface, screen: ScreenScope, step: EngineStepFactory): Omit<ElectronScreenMembers, 'keyboard'> {
  // Read per call, by the screen the call names: the first window is another one after a relaunch.
  const evaluate = step({ name: 'screen.evaluate', launches: true }, async (call, fn: (arg: unknown) => unknown, arg: unknown) => {
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'screen.evaluate cannot take a secret as its argument: fill it into a field with locator.fill');
    return await surface.evaluateInWindow(surface.screenWindow(call.screenId), fn, arg, call, 'screen.evaluate');
  });
  return {
    mouse: inputMembers(surface, step, 'screen').mouse,
    url: step({ name: 'screen.url', launches: true }, async (call) => surface.screenWindow(call.screenId).page.url()),
    locator: (selector) => selectorLocator(screen, selector, 'screen.locator()'),
    evaluate: <R, A>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R> => evaluate(fn as (arg: unknown) => unknown, arg) as Promise<R>,
    reload: step({ name: 'screen.reload', launches: true }, async (call) => surface.reloadWindow(surface.screenWindow(call.screenId), call, 'screen.reload')),
  };
}
