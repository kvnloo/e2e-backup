/**
 * The step builder an engine's `extend` receives: each function it builds
 * opens a step before any engine code runs, resolves the step's budget, and
 * hands the engine's code an `EngineCall` bounded by it.
 */
import type { EngineCall, EngineStepFactory, EngineStepOptions } from '../engine/index.ts';
import { engineCall } from '../engine/session.ts';
import { asEngineError, ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { stepTimeout, withAbort, withTimeout } from '../internal/time.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { AttemptEnvironment } from './fixtures.ts';

/** Step names: a dotted path of lower-camel identifiers, such as `browser.goto`. */
const STEP_NAME_PATTERN = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;

/**
 * The step builder over one locator engine: the attempt's own, or one
 * screen's (`LocatorEngine.onScreen`), whose calls then name that screen.
 * Timeouts are read per call, so an `@e2e-dev/core` session's
 * `setDefaultTimeout` moves them under a live member.
 */
export function engineStepFactory(environment: Pick<AttemptEnvironment, 'steps' | 'budget'>, engine: LocatorEngine): EngineStepFactory {
  return <Args extends unknown[], Result>(options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) => {
    const { name } = options;
    if (typeof name !== 'string' || !STEP_NAME_PATTERN.test(name)) {
      throw new ConfigurationError('INVALID_CONFIG', `step names an API as dotted lower-camel identifiers, such as browser.goto; got ${JSON.stringify(name)}`);
    }
    if (typeof run !== 'function') throw new ConfigurationError('INVALID_CONFIG', `step ${name} must be given the function it runs`);
    const kind = options.kind ?? 'resource';
    return (...args: Args): Promise<Result> => {
      const label = options.label?.(...args) ?? '';
      return environment.steps.run(kind, name, label, () => {
        const timeoutMs = stepBudget(options, args, engine, environment, name);
        const operation = engine.operation(timeoutMs === false ? undefined : timeoutMs);
        const { call, done } = engineCall(timeoutMs === false ? { ...operation, timeoutMs: environment.budget.deadline.remaining() } : operation);
        const pending = withAbort(
          () => translated(label === '' ? name : `${name} ${label}`, () => run(call, ...args)),
          environment.budget.signal,
          () => new TestError('CANCELLED', `${name} cancelled`),
        );
        const bounded = timeoutMs === false ? pending : withTimeout(pending, timeoutMs, () => new TestError('ACTION_FAILED', `${name} exceeded its timeout of ${timeoutMs}ms`));
        return bounded.finally(done);
      }, { verifies: options.verifies ?? kind === 'assertion' });
    };
  };
}

/** A step's budget in milliseconds, or `false` when the step owns its deadline and only the running phase's bounds it. */
function stepBudget<Args extends unknown[]>(
  options: EngineStepOptions<Args>,
  args: Args,
  engine: LocatorEngine,
  environment: Pick<AttemptEnvironment, 'budget'>,
  name: string,
): number | false {
  const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
  if (declared === false) return false;
  const budget = resolvedBudget(declared, engine, environment, name);
  if (options.extraTime === undefined) return budget;
  const extra = options.extraTime(...args);
  if (typeof extra !== 'number' || !Number.isFinite(extra) || extra < 0) {
    throw new ConfigurationError('INVALID_CONFIG', `step ${name} extraTime must return a finite number of milliseconds of 0 or more, got ${String(extra)}`);
  }
  return budget + extra;
}

/** The budget a step's `timeout` names, in milliseconds. */
function resolvedBudget(
  declared: 'action' | 'assertion' | 'test' | number | undefined,
  engine: LocatorEngine,
  environment: Pick<AttemptEnvironment, 'budget'>,
  name: string,
): number {
  switch (declared) {
    case undefined:
    case 'action':
      return engine.actionTimeout;
    case 'assertion':
      return engine.assertionTimeout;
    case 'test':
      return Math.max(0, environment.budget.deadline.remaining());
    default:
      return stepTimeout(declared, name) ?? engine.actionTimeout;
  }
}

/**
 * Runs one step body and maps an `EngineError` it rejects with onto the
 * runner taxonomy, as every other engine surface is mapped: a member that
 * lost its handle throws `INVALID_STATE`, which a test reads as
 * `APP_NOT_OPEN`. Anything else is rethrown as the body threw it. `call`
 * names the step and its label, so a timeout says what it waited for.
 */
async function translated<T>(call: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (cause) {
    throw asEngineError(cause) === undefined ? cause : translateEngineError(cause, ` in ${call}`);
  }
}
