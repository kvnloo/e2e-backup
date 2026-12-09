/**
 * A step builder that runs each step under the budget it declares, as the
 * harness does (`EngineStepOptions.timeout`): the action timeout by default,
 * the one a function returns, none of its own for false, plus what
 * `extraTime` adds. A copy of
 * `engineStepFactory` in core's `src/run/engine-steps.ts`, which an engine's
 * tests cannot import: keep the two in step.
 */

import { stepTimeout, TestError, withTimeout, type EngineCall, type EngineStepFactory, type EngineStepOptions } from '@e2e-dev/core/engine';

export function testSteps(actionMs: number, options: { readonly assertionMs?: number; readonly testMs?: number; readonly screenId?: string } = {}): EngineStepFactory {
  const signal = new AbortController().signal;
  return <Args extends unknown[], Result>(step: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) =>
    (...args: Args): Promise<Result> => {
      const declared = typeof step.timeout === 'function' ? step.timeout(...args) : step.timeout;
      const resolved =
        declared === false ? false
        : declared === undefined || declared === 'action' ? actionMs
        : declared === 'assertion' ? (options.assertionMs ?? actionMs)
        : declared === 'test' ? (options.testMs ?? 30_000)
        : (stepTimeout(declared, step.name) ?? actionMs);
      const budget = resolved === false ? false : resolved + (step.extraTime?.(...args) ?? 0);
      const call: EngineCall = { signal, timeoutMs: budget === false ? (options.testMs ?? 30_000) : budget, origin: 'test', ...(options.screenId === undefined ? {} : { screenId: options.screenId }) };
      const pending = run(call, ...args);
      if (budget === false) return pending;
      return withTimeout(pending, budget, () => new TestError('ACTION_FAILED', `${step.name} exceeded its timeout of ${budget}ms`));
    };
}
