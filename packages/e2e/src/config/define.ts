/**
 * Config file helpers. `defineConfig` keeps the config's inferred type and
 * types options that depend on other options in the config. `defineService`
 * defines a single service.
 */

import type { AgentTool } from '@e2e-dev/core/lib/types';
import type { Target } from '../types/project.ts';
import type { CopyableServiceValue, Service, ServiceMap, ServiceStartContext, ServiceValues } from '../types/services.ts';
import type { AgentsConfig } from '@e2e-dev/core';
import type { E2EConfig } from '../run-types.ts';

/** Each target with the keys `Target` doesn't have typed as `never`, so `defineConfig` refuses one, such as `platform`, as `satisfies E2EConfig` does. */
type KnownTargetKeys<Targets> = { readonly [Index in keyof Targets]: { readonly [Key in Exclude<keyof Targets[Index], keyof Target>]: never } };

/** The service a target's engine requires, `never` when it opens a fixed app or uses a broadly-typed `Engine`/`WebEngine`/`Target`. */
type EngineService<Entry> = Entry extends { readonly engine: { readonly service: infer Name } } ? Name : never;

/** A target whose engine's `app.service` is refused, the reason in place of the name. */
type RefusedService<Reason extends string> = { readonly engine: { readonly service: Reason } };

/** Non-distributive per-member error check for a target engine's `app.service` literal(s). */
type ServiceMemberError<Name, Services> = Name extends keyof Services & string
  ? [Exclude<ServiceValues<Services>[Name], undefined>] extends [never]
    ? `service "${Name}" starts nothing`
    : Exclude<ServiceValues<Services>[Name], undefined> extends { readonly url: string }
      ? never
      : `service "${Name}" must yield { url: string }`
  : `service "${Name & string}" is not in services`;

/**
 * What a target's engine `service` must satisfy: every literal name in it must
 * name a configured service whose value has a string `url`. Plain `string`
 * (from `web({ app: { service: str } })`) is rejected; broadly-typed `Engine`
 * / `WebEngine` / `Target` have optional `service?: string` and never reach here.
 */
type ServiceCheck<Name, Services> = [Name] extends [never]
  ? unknown
  : [string] extends [Name]
    ? RefusedService<'app.service must be a literal service name from services'>
    : [ServiceMemberError<Name, Services>] extends [never]
      ? unknown
      : RefusedService<ServiceMemberError<Name, Services>>;

/** The names a target's `needs` lists, `never` without `needs`. */
type NeededServices<Entry> = Entry extends { readonly needs?: infer Names } ? (Names extends readonly (infer Name)[] ? Name : never) : never;

/**
 * What a target's `needs` must satisfy: only names of configured services. A
 * list typed plain `string[]` (a target spread from an annotated one) is
 * checked when the config loads instead.
 */
type NeedsCheck<Names, Services> = [Names] extends [never]
  ? unknown
  : string extends Names
    ? unknown
    : [Exclude<Names, keyof Services>] extends [never]
      ? unknown
      : { readonly needs: readonly (`service "${Exclude<Names, keyof Services> & string}" is not in services` | (keyof Services & string))[] };

/**
 * Each target checked by `ServiceCheck` and `NeedsCheck`. Only a tuple, the
 * targets the config writes, is checked: while a function in the config waits
 * for its contextual type, TypeScript first checks the call with `Config` as
 * its constraint, whose targets are a plain array of every engine.
 */
type CheckedTargetServices<Targets, Services> = Targets extends readonly unknown[]
  ? number extends Targets['length']
    ? unknown
    : { readonly [Index in keyof Targets]: ServiceCheck<EngineService<Targets[Index]>, Services> & NeedsCheck<NeededServices<Targets[Index]>, Services> }
  : unknown;

/**
 * Returns `config` unchanged with its inferred type, so `typeof config` can
 * be a type argument of `test.extend`. Use it in place of
 * `satisfies E2EConfig` so options that depend on other options in the
 * config are typed.
 */
export function defineConfig<
  const Config extends Omit<E2EConfig<ServiceValues<Services>>, 'agents'> & { readonly agents?: CheckedAgents<NoInfer<ServiceValues<Services>>> },
  Services extends ServiceMap = {},
>(
  config: Config &
    { readonly services?: Services } &
    { readonly [Key in Exclude<keyof Config, keyof E2EConfig>]: never } &
    { readonly targets: KnownTargetKeys<Config['targets']> & NoInfer<CheckedTargetServices<Config['targets'], Services>> },
): Config {
  return config;
}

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
 * yields for both the config and tests, and whether it starts on its own. A yielded value that can't be copied
 * to tests is a type error.
 */
export function defineService<Value extends object, const AutoStart extends boolean = true>(
  service: Service<Value, AutoStart> & { start(context: ServiceStartContext): AsyncGenerator<NoInfer<CopyableServiceValue<Value>>, void, undefined> },
): Service<Value, NoInfer<AutoStart>> {
  return service;
}
