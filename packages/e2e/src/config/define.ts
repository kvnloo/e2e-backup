/**
 * Config file helpers. `defineConfig` keeps the config's inferred type and
 * types options that depend on other options in the config. `defineService`
 * defines a single service.
 */

import type { AgentTool } from '@e2e-dev/core/lib/types';
import type { TargetNeeds } from '../types/fixtures.ts';
import type { Target } from '../types/project.ts';
import type { AutoStartOf, CopyableServiceValue, NeedsOf, PresentNeeds, Service, ServiceDeclaration, ServiceMap, ServiceNeeds, ServiceStartContext, ServiceValues } from '../types/services.ts';
import type { AgentsConfig } from '@e2e-dev/core';
import type { E2EConfig } from '../run-types.ts';

/**
 * Returns `config` unchanged with its inferred type, so `typeof config` can
 * be a type argument of `test.extend`. Use it in place of
 * `satisfies E2EConfig` so options that depend on other options in the
 * config are typed.
 *
 * `Needs` checks each target's explicit dependencies. `Entries` keeps those
 * dependencies paired with each engine's service for the agent tools.
 * Inferring them separately from `Config` avoids a cycle where the tool
 * factories depend on the type of the config that contains them.
 */
export function defineConfig<
  const Config extends Omit<E2EConfig, 'agents' | 'services' | 'targets'> & object,
  Services extends ServiceMap = {},
  const Needs extends readonly unknown[] = readonly unknown[],
  ServiceName extends string = Extract<keyof Services, string>,
  const Entries extends readonly unknown[] = readonly unknown[],
>(
  config: { readonly [Key in keyof Config]: Key extends 'targets' ? (readonly unknown[] extends Needs ? Config[Key] : unknown) : Config[Key] } &
    // Inline services need a context before TypeScript knows `Services`. Give
    // them `ServiceMap` and infer the names separately so a target's `needs`
    // can be checked even while `Services` is still `{}`. Keep the two `services`
    // members separate or inference drops a branch of `ci ? { backend } : {}`.
    { readonly services?: Services & NoInfer<CheckedServices<Services>> & ServiceMap } &
    { readonly services?: { readonly [Name in ServiceName]?: ServiceMap[string] } } &
    { readonly [Key in Exclude<keyof Config, keyof E2EConfig>]: never } &
    { readonly targets: { readonly [Index in keyof Needs]: CheckedTarget<Needs[Index], Services, ServiceName> } } &
    { readonly targets: Entries } &
    { readonly agents?: CheckedAgents<NoInfer<ServiceValues<Services, TargetNeeds<Entries[number]>>>> } &
    { readonly [Key in TargetErrors<Config, Services, ServiceName>]: never },
): Config;
/**
 * A config whose `targets` TypeScript can't type one target at a time, such
 * as `ci ? [shop, blog] : [shop]`: it makes one tuple of the two lists, and
 * one of them doesn't fit it. The tool factories see a service with
 * `autoStart: false` as possibly `undefined`, and `needs` is checked as
 * above, with `NeededName` holding the keys of every target's `needs` and
 * `ServiceName` the names in `services`. `NeededName` has no default, and a
 * services map isn't a string, so a `Config` given as a type argument, with
 * `Services` or without, skips this signature, which doesn't check targets
 * against it.
 */
export function defineConfig<
  const Config extends Omit<E2EConfig, 'agents' | 'services' | 'targets'> & object,
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- infers the names in needs across alternative target arrays
  NeededName extends string,
  Services extends ServiceMap = {},
  ServiceName extends string = Extract<keyof Services, string>,
>(
  config: { readonly [Key in keyof Config]: Key extends 'targets' ? unknown : Config[Key] } &
    { readonly services?: Services & NoInfer<CheckedServices<Services>> & ServiceMap } &
    { readonly services?: { readonly [Name in ServiceName]?: ServiceMap[string] } } &
    { readonly [Key in Exclude<keyof Config, keyof E2EConfig>]: never } &
    { readonly targets: readonly CheckedTarget<{ readonly [Name in NeededName]?: Service<object, boolean> }, Services, ServiceName>[] } &
    { readonly agents?: CheckedAgents<NoInfer<ServiceValues<Services>>> } &
    { readonly [Key in TargetErrors<Config, Services, ServiceName>]: never },
): Config;
export function defineConfig(config: object): object {
  return config;
}

/** Every service name that `Services` always defines, falling back to `ServiceName` when `Services` is still `{}`. */
type AlwaysDefinedServiceName<Services, ServiceName> = [keyof Services] extends [never]
  ? ServiceName
  : keyof AlwaysDefined<Services>;

/** Only web engines require a URL. During inference only the service names may be known. */
type EngineServiceError<Engine, Name extends string, Services, ServiceName> =
  string extends Name
    ? 'a target engine app.service must be a literal service name in services'
    : Name extends AlwaysDefinedServiceName<Services, ServiceName>
      ? Engine extends { readonly platform: 'web' }
        ? Name extends keyof Services
          ? Services[Name] extends Service<{ readonly url: string }, boolean, ServiceNeeds>
            ? never
            : `service "${Name}" required by a target engine must yield { url: string }`
          : never
        : never
      : `service "${Name}" required by a target engine is not always defined in services`;

/** Check the engine and its service together for each target in the config. */
type TargetErrors<Config, Services, ServiceName> = Config extends { readonly targets: readonly (infer Each)[] }
  ? Each extends unknown
    ? `a target has no ${Exclude<keyof Each, keyof Target> & string}` |
      (Each extends { readonly engine: { readonly service: infer Name extends string } }
        ? EngineServiceError<Each['engine'], Name, Services, ServiceName>
        : never)
    : never
  : never;

/**
 * A target that lists `Needs` in `needs`. Each key of `needs` must be a
 * service the config always defines, and its value must fit that service. That
 * the value is the same object `services` has is checked when the runner loads
 * the config. TypeScript infers `Needs` as `unknown` for a target in a list a
 * condition picks, like `ci ? [shop] : [blog]`, so that target's `needs` is
 * checked against the services the config always defines, or as an object of
 * services when it always defines none.
 */
type CheckedTarget<Needs, Services, ServiceName = never> = Omit<Target, 'needs'> & {
  readonly needs?: unknown extends Needs
    ? ([keyof AlwaysDefined<Services>] extends [never] ? ServiceNeeds : AlwaysDefined<Services>)
    : Needs & ServiceNeeds & NoInfer<DefinedNeeds<Needs, Services, ServiceName>>;
};

/** The services `Services` always defines, each one a target may need. */
type AlwaysDefined<Services> = { readonly [Name in keyof Services as undefined extends Services[Name] ? never : Name]?: Services[Name] };

/**
 * Each service's `needs`, checked as a target's is, in each services map a
 * condition can give, like `ci ? { backend, seed } : {}`. Services that need
 * each other in a cycle are refused when the runner loads the config.
 */
type CheckedServices<Services> = Services extends unknown ? { readonly [Name in keyof Services]: CheckedService<Services[Name], Services> } : never;

/**
 * One entry of `services`, each member of a union like `ci ? seed : undefined`
 * checked on its own. Its `start` is checked one way against its `needs`, as
 * `defineService` checks it, so an entry written in `services` whose `start`
 * reads a service its `needs` doesn't list is refused too. An optional
 * `needs`, as a spread like `...(ci ? { needs } : {})` gives, may be missing.
 */
type CheckedService<Entry, Services> = Entry extends { readonly start: unknown; readonly needs?: infer Needs }
  ? {
    readonly needs?: DefinedNeeds<Needs, Services>;
    readonly start: (context: ServiceStartContext<Entry extends { readonly needs: infer Present } ? NeedsOf<Present> : unknown extends Needs ? {} : NeedsOf<Needs> | {}>) => unknown;
  }
  : Entry;

/**
 * `Needs` with each value a service of the same name in `Services`, or
 * `never` for a name `Services` may not define. The names come from every
 * member of a union, like `ci ? { payments, sms } : { payments }`, so each
 * member is checked for all of them. A `needs` typed with an index
 * signature, such as the one of a target typed by an annotation, is checked
 * when the runner loads the config. A name in `ServiceName` passes with any
 * service when `Services` has no names, as `defineConfig` explains, and the
 * runner checks it when it loads the config.
 */
type DefinedNeeds<Needs, Services, ServiceName = never> = PresentNeeds<Needs> & (string extends NeedName<Needs>
  ? unknown
  : {
    readonly [Name in NeedName<Needs>]?: Name extends keyof Services
      ? (undefined extends Services[Name] ? never : Services[Name])
      : Name extends ServiceName ? ([NeedName<Services>] extends [never] ? ServiceMap[string] : never) : never;
  });

/** The names any member of `Needs` has. */
type NeedName<Needs> = Needs extends unknown ? keyof Needs : never;

/**
 * The config's agents, with a tool factory declared as a function rather
 * than as `AgentToolFactory`'s method. TypeScript compares a method's
 * parameter both ways, so a factory that reads a service the config doesn't
 * start would still be an `E2EConfig`. A function's parameter is compared
 * one way, so `Values` must be assignable to what the factory reads.
 */
type CheckedAgents<Values> = AgentsConfig<AgentTool | ((context: { readonly services: Values }) => AgentTool)>;

/**
 * Returns `service` unchanged, preserving the inferred type that `start`
 * yields for both the config and tests, whether it starts on its own, and
 * the services it needs, whose values `start` receives. A yielded value
 * that can't be copied to tests is a type error.
 */
export function defineService<Value extends object, AutoStart extends boolean | undefined = true, Needs extends ServiceNeeds | undefined = {}>(
  service: Service<Value, NoInfer<AutoStartOf<AutoStart>>, NoInfer<NeedsOf<Needs>>> &
    ServiceDeclaration<AutoStart, Needs> &
    // A function rather than `Service`'s method, so its parameter is
    // compared one way: a `start` that reads a service `needs` doesn't list,
    // such as another service's `start`, is refused.
    { start: (context: ServiceStartContext<NoInfer<NeedsOf<Needs>>>) => AsyncGenerator<NoInfer<CopyableServiceValue<Value>>, void, undefined> },
  // `NoInfer` keeps a contextual type, like an entry of `services` or
  // `satisfies ServiceMap`, from inferring `AutoStart` as `boolean` from the
  // return type. That would type a service without `autoStart` as possibly
  // `undefined`.
): Service<Value, NoInfer<AutoStartOf<AutoStart>>, NoInfer<NeedsOf<Needs>>>;
export function defineService(service: object): object {
  return service;
}
