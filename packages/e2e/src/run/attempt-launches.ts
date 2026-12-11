/**
 * Whether a test attempt launches its target's engine. The worker decides it
 * per attempt (execute.ts) and the runner per target before any worker
 * starts (`engine.prepare`), both from this one predicate, so a target the
 * runner prepares nothing for never meets an attempt that needs its engine.
 */

import type { BuiltInTarget } from '@e2e-dev/core/lib/run/fixtures';
import { planAttempt } from '../collect/fixture-plan.ts';
import { hooksFor, type ModuleRegistration, type RegisteredTest, type TestHook } from '../collect/registry.ts';
import type { Collection } from '../collect/collect.ts';
import type { TestTargetPair } from '../collect/select.ts';
import type { TargetWorkPlan } from './units.ts';

/** What an attempt is, beside its fixtures, that decides whether it launches. */
export interface AttemptLaunchFacts {
  /** `FixturePlan.launches`: the test or a hook of it destructures a fixture that needs the engine. */
  readonly fixtures: boolean;
  /** A serial group member, which runs on the group's shared session. */
  readonly serial: boolean;
  /** `e2e run --step`: a held step reads the screen. */
  readonly stepping: boolean;
  /** The test restores a session (`session` option). */
  readonly restoresSession: boolean;
  /** A setup test, which saves the session it ends on. */
  readonly setup: boolean;
}

/** Whether the attempt launches its engine. */
export function attemptLaunches(facts: AttemptLaunchFacts): boolean {
  return facts.fixtures || facts.serial || facts.stepping || facts.restoresSession || facts.setup;
}

/**
 * A test's hooks of one kind in execution order.
 * `beforeEach` runs outer scope to inner, each scope's hooks in declaration
 * order, wherever in the file a scope's hooks were declared relative to the
 * test or to nested groups. `afterEach` mirrors it: inner scope to outer,
 * each scope's hooks in reverse declaration order.
 */
export function testHooksFor(registration: Pick<ModuleRegistration, 'hooks'>, test: Pick<RegisteredTest, 'group'>, kind: TestHook['kind']): TestHook[] {
  const ordered = hooksFor(registration, test).filter((hook): hook is TestHook => hook.kind === kind);
  return kind === 'beforeEach' ? ordered : ordered.toReversed();
}

/**
 * Whether running `pair` launches the engine, read from its file's
 * collected registration before any worker imports it. A test that breaks a
 * fixture rule fails before its launch, as its attempt does.
 */
function pairLaunches(target: BuiltInTarget, pair: TestTargetPair, registration: Pick<ModuleRegistration, 'hooks'>, stepping: boolean): boolean {
  let fixtures = false;
  try {
    fixtures = planAttempt(target, pair.test, [...testHooksFor(registration, pair.test, 'beforeEach'), ...testHooksFor(registration, pair.test, 'afterEach')]).launches;
  } catch {
    // The attempt fails on the same rule before it launches anything.
  }
  return attemptLaunches({
    fixtures,
    serial: pair.test.serialRoot !== undefined,
    stepping,
    restoresSession: pair.options.session !== undefined,
    setup: pair.test.kind === 'setup',
  });
}

/**
 * Whether a test the plan runs launches the target's engine. A target none
 * does, an API-only suite of `{ request }` tests, prepares nothing: no browser
 * download, no device lease.
 */
export function targetLaunches(plan: TargetWorkPlan, collection: Collection, stepping: boolean): boolean {
  const registrations = new Map(collection.files.map((file) => [file.file, file.registration]));
  return [...plan.setupUnits, ...plan.fileUnits].some((unit) =>
    unit.pairs.some((pair) => {
      const registration = registrations.get(pair.test.file);
      return registration === undefined || pairLaunches(plan.target, pair, registration, stepping);
    }),
  );
}
