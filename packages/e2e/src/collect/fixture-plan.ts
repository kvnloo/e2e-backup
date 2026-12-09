/**
 * Which fixtures a piece of test code needs, and in what order: the ones its
 * functions name, the ones those fixtures name in turn, and the `auto` ones.
 * Planning runs no fixture, so the rules it enforces (a suite hook or worker
 * fixture that reads worker fixtures only, a name it has, no cycle) fail at
 * collection, and again in the worker before anything is set up. A test
 * fixture's name no fixture here has may be a member the engine adds to
 * `context`, which only the attempt knows: the plan defers it to the attempt
 * (`FixturePlan.deferred`).
 */

import { builtInFixtures, DECLARED_BUILT_INS, type BuiltInFixtures, type BuiltInTarget } from '@e2e-dev/core/lib/run/fixtures';
import type { FixtureScope } from '@e2e-dev/core/lib/types';
import type { SourceLocation } from '@e2e-dev/core/lib/internal/source';
import { FixtureUseError } from './fixture-errors.ts';
import type { FixtureDefinition, RegisteredHook, RegisteredTest, SuiteHook, TestHook } from './registry.ts';

/** A registered test body or hook, as the planner reads it: the fixtures its function names, and where it is. */
export type FixtureUser = (Pick<RegisteredTest, 'kind' | 'titlePath'> | Pick<RegisteredHook, 'kind'>) & {
  readonly names: readonly string[];
  readonly source?: SourceLocation | undefined;
};

/** How an error names a test body or a hook: `test "signs in"`, `setup test "auth"`, `beforeEach hook`. */
export function describeUser(user: Pick<RegisteredTest, 'kind' | 'titlePath'> | Pick<RegisteredHook, 'kind'>): string {
  if (!('titlePath' in user)) return `${user.kind} hook`;
  return `${user.kind === 'setup' ? 'setup test' : 'test'} ${JSON.stringify(user.titlePath.join(' > '))}`;
}

/** How an error names a `test.extend()` fixture of `scope`: `fixture "page"`, `worker fixture "database"`. */
export function describeFixture(name: string, scope: FixtureScope | undefined): string {
  return `${scope === 'worker' ? 'worker fixture' : 'fixture'} "${name}"`;
}

/**
 * What one function receives: each fixture it names, and what the name
 * stands for, a `test.extend()` fixture or, when undefined, a built-in.
 */
export type FixtureInputs = ReadonlyMap<string, FixtureDefinition | undefined>;

/** One fixture a plan sets up. */
export interface PlannedFixture {
  readonly definition: FixtureDefinition;
  /** The scope it declares, else `test`. */
  readonly scope: FixtureScope;
  readonly inputs: FixtureInputs;
}

/** What to set up for one piece of test code, and what each of its functions receives. */
export interface FixturePlan {
  /** The fixtures to set up: in declaration order, each after the fixtures it names. */
  readonly order: readonly PlannedFixture[];
  /** What each function of the code receives, by the test or hook it was registered as. */
  readonly inputs: ReadonlyMap<FixtureUser, FixtureInputs>;
  /**
   * The built-ins named that no core fixture is: members the engine adds to
   * `context`, which the attempt holds under their own names too, or names
   * the attempt refuses. `what` is the code that names it, for the error.
   */
  readonly deferred: readonly DeferredFixture[];
}

/** A name the plan left to the attempt, the code that names it, and the fixtures that code sees beside what the engine adds. */
export interface DeferredFixture {
  readonly name: string;
  readonly what: string;
  readonly available: readonly string[];
}

const SCOPE_RULE = 'beforeAll, afterAll, and worker fixtures see worker fixtures only, since a test fixture is set up for one test. Use it in beforeEach, or save the state it builds with test.setup()';

/**
 * Walks the fixtures a plan needs, each after the fixtures it names.
 * `builtIns` are the target's, or, while a `test.extend()` call is checked,
 * the ones known before any target is.
 */
class Planner {
  /** Every fixture visited, with what each name its function reads resolved to. */
  readonly inputs = new Map<FixtureDefinition, FixtureInputs>();
  /** The names left to the attempt, each once per code that names it. */
  readonly deferred: DeferredFixture[] = [];
  private readonly state = new Map<FixtureDefinition, 'visiting' | 'done'>();

  constructor(
    private readonly chain: readonly FixtureDefinition[],
    private readonly builtIns: Omit<BuiltInFixtures, 'attemptless'>,
  ) {}

  /**
   * The chain fixture `name` stands for. A fixture that names itself reads
   * the one of its name declared before it, which it extends; any other
   * reader gets the last one declared, so an override reaches everyone.
   */
  declared(name: string, from?: FixtureDefinition): FixtureDefinition | undefined {
    const before = from !== undefined && from.name === name ? this.chain.slice(0, this.chain.indexOf(from)) : this.chain;
    return before.findLast((definition) => definition.name === name);
  }

  /** The scope of `definition`: the one it declares, else `test`, even when it extends another fixture. */
  scopeOf(definition: FixtureDefinition): FixtureScope {
    return definition.scope ?? 'test';
  }

  /** Whether `definition` is set up without being named: what it declares, else not, even when it extends another fixture. */
  autoOf(definition: FixtureDefinition): boolean {
    return definition.auto ?? false;
  }

  private onTarget(): string {
    return this.builtIns.targetName === undefined ? '' : ` on target "${this.builtIns.targetName}"`;
  }

  /**
   * Resolves `name`, which the code `what` describes reads, to the chain
   * fixture it stands for, or to undefined for a built-in; `source` is where
   * that code is. `scope` is how long the code lives: a suite hook or a
   * worker fixture (`worker`) cannot read a test fixture. `from` is the
   * fixture reading it, which sees the fixtures of its own `test.extend()`
   * call and of the ones before it, and every fixture that extends a built-in.
   */
  resolve(name: string, what: string, source: SourceLocation | undefined, scope: FixtureScope, from?: FixtureDefinition): FixtureDefinition | undefined {
    const builtIn = this.builtIns.scope(name);
    const definition = this.declared(name, from);
    const visible = this.chain.filter((each) => from === undefined || each.layer <= from.layer);
    if (definition === undefined && builtIn === undefined) {
      const available = [...new Set([...this.builtIns.names, ...visible.filter((each) => each !== from).map((each) => each.name)])].toSorted();
      // Maybe a member the engine adds to `context`, a test fixture of its name too, known once the attempt runs.
      if (scope === 'test') {
        if (!this.deferred.some((each) => each.name === name && each.what === what)) this.deferred.push({ name, what, available });
        return undefined;
      }
      throw new FixtureUseError(`${what} names "${name}": ${this.builtIns.missing(name, available)}; if the engine adds it to context, it is a test fixture: ${SCOPE_RULE}`, source);
    }
    if (definition !== undefined && builtIn === undefined && !visible.some((each) => each.name === name)) {
      throw new FixtureUseError(
        `${what} names "${name}", which a later test.extend() declares: a fixture sees the fixtures of its own extend() call and of the ones before it`,
        source,
      );
    }
    if (scope === 'worker' && (definition === undefined ? builtIn : this.scopeOf(definition)) === 'test') {
      throw new FixtureUseError(`${what} names "${name}", a test fixture${this.onTarget()}: ${SCOPE_RULE}`, source);
    }
    return definition;
  }

  /** Resolves what `definition` names, and what those fixtures name. `path` is the fixtures that led here, outermost first. */
  visit(definition: FixtureDefinition, path: readonly FixtureDefinition[] = []): void {
    const state = this.state.get(definition);
    if (state === 'done') return;
    if (state === 'visiting') {
      const cycle = [...path.slice(path.indexOf(definition)), definition].map((each) => `"${each.name}"`).join(' -> ');
      throw new FixtureUseError(`fixtures depend on each other in a cycle: ${cycle}. A fixture cannot name one that needs it`, definition.source);
    }
    this.state.set(definition, 'visiting');
    this.autoOf(definition);
    const scope = this.scopeOf(definition);
    const what = describeFixture(definition.name, scope);
    const inputs = new Map<string, FixtureDefinition | undefined>();
    for (const name of definition.names) {
      const dependency = this.resolve(name, what, definition.source, scope, definition);
      inputs.set(name, dependency);
      if (dependency !== undefined) this.visit(dependency, [...path, definition]);
    }
    this.state.set(definition, 'done');
    this.inputs.set(definition, inputs);
  }
}

/**
 * Checks the fixtures one `test.extend()` call added (`added`, the end of
 * `chain`) as far as they can be before a target is known: each function
 * destructures its first parameter, no two fixtures need each other, and a
 * worker fixture names no fixture known to be a test fixture.
 */
export function checkDeclaredFixtures(chain: readonly FixtureDefinition[], added: readonly FixtureDefinition[]): void {
  const planner = new Planner(chain, DECLARED_BUILT_INS);
  for (const definition of added) planner.visit(definition);
}

interface PlanRequest {
  readonly target: BuiltInTarget;
  readonly chain: readonly FixtureDefinition[];
  /** `test` for an attempt (its hooks and body), `worker` for a suite hook. */
  readonly scope: FixtureScope;
  /** The functions about to run with the fixtures. */
  readonly users: readonly FixtureUser[];
}

/**
 * Plans the fixtures of `chain` that `users` need on `target`: the ones they
 * name, the ones those name, and the `auto` ones (a suite hook sets up no
 * test fixture, `auto` or not). Throws a `FixtureUseError`, before anything
 * is set up, for a name no target in the config has a fixture for, a test
 * fixture named by a suite hook or a worker fixture, and a cycle.
 */
function planFixtures(request: PlanRequest): FixturePlan {
  const { target, chain, scope, users } = request;
  const builtIns = builtInFixtures(target);
  const planner = new Planner(chain, builtIns);
  // An auto fixture is a root where its name stands for it: one that an
  // override extends is reached through the override, or not at all.
  const stands = (definition: FixtureDefinition): boolean => planner.declared(definition.name) === definition;
  const roots = new Set(chain.filter((definition) => stands(definition) && planner.autoOf(definition) && (scope === 'test' || planner.scopeOf(definition) === 'worker')));
  const inputs = new Map<FixtureUser, FixtureInputs>();
  for (const user of users) {
    const what = describeUser(user);
    const resolved = new Map(user.names.map((name) => [name, planner.resolve(name, what, user.source, scope)]));
    inputs.set(user, resolved);
    for (const definition of resolved.values()) if (definition !== undefined) roots.add(definition);
  }
  for (const definition of roots) planner.visit(definition);

  // Declaration order over everything reached, each fixture after the ones
  // it names: a fixture's place does not depend on who named it, and a suite
  // that names every fixture sets them up as it did before setup was on demand.
  const order: PlannedFixture[] = [];
  const placed = new Map<FixtureDefinition, PlannedFixture>();
  const place = (definition: FixtureDefinition): PlannedFixture => {
    const known = placed.get(definition);
    if (known !== undefined) return known;
    const own = planner.inputs.get(definition) ?? new Map<string, undefined>();
    for (const dependency of own.values()) if (dependency !== undefined) place(dependency);
    const planned: PlannedFixture = { definition, scope: planner.scopeOf(definition), inputs: own };
    placed.set(definition, planned);
    order.push(planned);
    return planned;
  };
  for (const definition of chain) if (planner.inputs.has(definition)) place(definition);
  return { order, inputs, deferred: planner.deferred };
}

/**
 * The plan of one test attempt, resolved as one unit: what the body and
 * every `beforeEach` and `afterEach` hook that applies name, over the test's
 * own chain. A fixture only an `afterEach` names is set up before the first
 * `beforeEach`, never on the cleanup budget.
 */
export function planAttempt(
  target: BuiltInTarget,
  test: Pick<RegisteredTest, 'kind' | 'titlePath' | 'names' | 'source' | 'fixtures'>,
  hooks: readonly TestHook[],
): FixturePlan {
  return planFixtures({ target, chain: test.fixtures, scope: 'test', users: [...hooks, test] });
}

/** The plan of one `beforeAll` or `afterAll` hook, over the chain it was registered through. */
export function planSuiteHook(target: BuiltInTarget, hook: SuiteHook): FixturePlan {
  return planFixtures({ target, chain: hook.fixtures, scope: 'worker', users: [hook] });
}
