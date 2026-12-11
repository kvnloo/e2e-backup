/**
 * The step builder an engine's `extend` receives: each function it builds
 * opens a step before any engine code runs, resolves the step's budget, and
 * hands the engine's code an `EngineCall` bounded by it.
 */
import type { EngineCall, EngineStepBudget, EngineStepFactory, EngineStepOptions } from '../engine/index.ts';
import { engineCall } from '../engine/session.ts';
import { asEngineError, ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { stepTimeout, withAbort, withTimeout } from '../internal/time.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { ResolvedConfig } from '../config/resolve.ts';
import type { AttemptEnvironment } from './fixtures.ts';

/** Step names: a dotted path of lower-camel identifiers, such as `context.goto`. */
const STEP_NAME_PATTERN = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;

/** The budgets a step names rather than gives in milliseconds; undefined is the action timeout. */
const NAMED_BUDGETS: ReadonlySet<unknown> = new Set([undefined, 'action', 'assertion', 'test', 'lifecycle']);

/** What a step builder runs its steps in; `config.timeout` bounds a lifecycle step no program default bounds. */
export type StepEnvironment = Pick<AttemptEnvironment, 'steps' | 'budget'> & { readonly config: Pick<ResolvedConfig, 'timeout'> };

/**
 * The step builder over one locator engine: the attempt's own, or one
 * screen's (`LocatorEngine.onScreen`), whose calls then name that screen.
 * Timeouts are read per call, so the defaults `launch({ timeout })` sets
 * apply to every member.
 */
export function engineStepFactory(environment: StepEnvironment, engine: LocatorEngine): EngineStepFactory {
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
        const body = async (): Promise<Result> => {
          options.check?.(...args);
          const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
          // Checked before the launch: a step with a timeout it refuses launches nothing.
          if (declared !== false && !NAMED_BUDGETS.has(declared)) stepTimeout(declared, name);
          // The one cold launch runs on its own budget within the attempt, before the step's own timeout starts.
          if (options.launches === true) await engine.session.app.ensureLaunched(engine.operationWithin(environment.budget.deadline));
          const timeoutMs = declared === false ? false : resolvedBudget(declared, engine, environment, name);
          const operation = engine.operation(timeoutMs === false ? undefined : timeoutMs);
          const { call, done } = engineCall(timeoutMs === false ? { ...operation, timeoutMs: environment.budget.deadline.remaining() } : operation);
          const running = run(call, ...args);
          const bounded = timeoutMs === false ? running : withTimeout(running, timeoutMs, () => new TestError('ACTION_FAILED', `${name} exceeded its timeout of ${timeoutMs}ms`));
          try {
            return await bounded;
          } finally {
            done();
          }
        };
        return withAbort(() => translated(label === '' ? name : `${name} ${label}`, body), environment.budget.signal, () => new TestError('CANCELLED', `${name} cancelled`));
      }, { verifies: options.verifies ?? kind === 'assertion' });
    };
  };
}

/** The budget a step's `timeout` names, in milliseconds. */
function resolvedBudget(
  declared: Exclude<EngineStepBudget, false> | undefined,
  engine: LocatorEngine,
  environment: StepEnvironment,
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
    case 'lifecycle':
      // As `appLifecycle` bounds an open: a session with no deadline of its own still has one for each navigation.
      return Math.min(engine.lifecycleTimeout ?? environment.config.timeout, Math.max(0, environment.budget.deadline.remaining()));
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
