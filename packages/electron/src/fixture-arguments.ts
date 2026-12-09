/** What `context.electron` and each screen's members check of a test's arguments alike, and the steps they are built from. */

import { customLocator, isSecret, TestError, type EngineCall, type EngineStepFactory, type EngineStepOptions, type Locator, type Screen } from '@e2e-dev/core/engine';
import { selectorExpression } from './locate.ts';

/** A locator for a CSS selector, in the window `screen` reads. */
export function selectorLocator(screen: Screen, selector: string, api: string): Locator {
  if (typeof selector !== 'string' || selector.trim() === '') throw new TestError('INVALID_ARGUMENT', `${api} takes a CSS selector string`);
  return customLocator(screen, selectorExpression(selector));
}

/** Whether a value is a secret handle or holds one in an array or a plain object, at any depth. */
export function holdsSecret(value: unknown, seen = new Set<unknown>()): boolean {
  if (isSecret(value)) return true;
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  return (Array.isArray(value) ? value : Object.values(value)).some((item) => holdsSecret(item, seen));
}

/** A budget of the harness's: what a step whose call names no `timeout` of its own gets. */
type DefaultBudget = 'action' | 'assertion' | 'test' | false;

/**
 * A step whose `timeout` option, read off its arguments by `timeoutOf`, is
 * its budget, and `fallback` when the call names none: the step builder
 * reads a function's undefined as the action timeout, which an assertion or
 * a launch does not take.
 */
export function timedStep<Args extends unknown[], Result>(
  step: EngineStepFactory,
  options: Omit<EngineStepOptions<Args>, 'timeout'>,
  fallback: DefaultBudget,
  timeoutOf: (...args: Args) => unknown,
  run: (call: EngineCall, ...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  const byDefault = step<Args, Result>({ ...options, timeout: fallback }, run);
  // The step builder checks the value: a timeout that is no number of milliseconds fails the call.
  const byOption = step<Args, Result>({ ...options, timeout: (...args) => timeoutOf(...args) as number }, run);
  return (...args) => (timeoutOf(...args) === undefined ? byDefault : byOption)(...args);
}

/** The `timeout` option of an options bag, whatever else the bag holds. */
export function timeoutOption(options: unknown): unknown {
  return typeof options === 'object' && options !== null ? (options as { readonly timeout?: unknown }).timeout : undefined;
}
