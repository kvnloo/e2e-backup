/**
 * The engine manifest: `defineEngine` validates an engine at config load,
 * synchronously and loudly, and computes its capability set. A misspelled
 * member, an undeclared dependency, or a hook where data belongs is
 * `INVALID_CONFIG`, never a silent demotion to a lower tier.
 */

import { engineBrand } from '../internal/brands.ts';
import { ConfigurationError } from '../internal/errors.ts';
import { isRecord } from '../internal/objects.ts';
import type { Screen } from '../types.ts';
import { ENGINE_SPI_VERSION, KNOWN_LOCATOR_ACTION_KINDS, POINTER_ACTION_KINDS } from './contract.ts';
import type { Engine, EngineCapability, EngineDisposable, EngineExtension, EngineHandle, EngineStepFactory } from './index.ts';

/** Every key an engine may declare; anything else is rejected at config load. */
const KNOWN_KEYS = [
  'name',
  'version',
  'spiVersion',
  'platform',
  'validate',
  'doctor',
  'prepare',
  'start',
  'observe',
  'locate',
  'perform',
  'actions',
  'performAt',
  'pointerActions',
  'readStyle',
  'measureViewportIntersection',
  'info',
  'navigate',
  'back',
  'resize',
  'restart',
  'reset',
  'flush',
  'keyboard',
  'screens',
  'storage',
  'artifacts',
  'extend',
] as const satisfies readonly (keyof Engine<EngineDisposable, unknown>)[];

/** Hooks of the nested groups, closed like the top level. */
const NESTED_HOOKS = {
  keyboard: ['type', 'press', 'dismiss'],
  screens: ['list', 'focus', 'close', 'open'],
  storage: ['get', 'set'],
  artifacts: ['screenshot', 'startVideo', 'stopVideo'],
} as const;

const FUNCTION_MEMBERS = [
  'validate',
  'doctor',
  'prepare',
  'start',
  'observe',
  'locate',
  'perform',
  'performAt',
  'readStyle',
  'measureViewportIntersection',
  'info',
  'navigate',
  'back',
  'resize',
  'restart',
  'reset',
  'flush',
  'extend',
] as const;

function invalid(name: string, detail: string): ConfigurationError {
  return new ConfigurationError('INVALID_CONFIG', `engine "${name}": ${detail}`);
}

/**
 * Validates one capability group (`keyboard`, `screens`, `storage`,
 * `artifacts`): a plain object whose keys are closed and whose members are
 * functions. Returns a frozen copy with every function bound to the group,
 * so class-based bodies work.
 */
function group<K extends keyof typeof NESTED_HOOKS>(name: string, key: K, value: unknown, required: readonly string[]): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw invalid(name, `${key} must be an object`);
  const hooks: readonly string[] = NESTED_HOOKS[key];
  for (const member of Object.keys(value)) {
    if (!hooks.includes(member)) throw invalid(name, `${key} has unknown key "${member}"; expected one of ${hooks.join(', ')}`);
  }
  const bound: Record<string, unknown> = {};
  for (const member of hooks) {
    const fn = value[member];
    if (fn === undefined) {
      if (required.includes(member)) throw invalid(name, `${key}.${member} must be a function`);
      continue;
    }
    if (typeof fn !== 'function') throw invalid(name, `${key}.${member} must be a function`);
    bound[member] = fn.bind(value);
  }
  return Object.freeze(bound);
}

/**
 * Validates a declared kind list (`actions.kinds`, `pointerActions.kinds`):
 * a non-empty list of known kinds, each once.
 */
function declaredKinds<Kind extends string>(name: string, member: string, value: unknown, known: readonly Kind[]): readonly Kind[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid(name, `${member} must be a non-empty array of action kinds (${known.join(', ')})`);
  }
  const seen = new Set<string>();
  for (const kind of value) {
    if (typeof kind !== 'string' || !(known as readonly string[]).includes(kind)) {
      throw invalid(name, `${member} names unknown kind ${JSON.stringify(kind)}; expected one of ${known.join(', ')}`);
    }
    if (seen.has(kind)) throw invalid(name, `${member} lists "${kind}" twice`);
    seen.add(kind);
  }
  return Object.freeze([...(value as Kind[])]);
}

/** Validates `actions`: `{ kinds, modifiers? }`. */
function declaredActions(name: string, value: unknown): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw invalid(name, 'actions must be an object: { kinds, modifiers? }');
  for (const key of Object.keys(value)) {
    if (key !== 'kinds' && key !== 'modifiers') throw invalid(name, `actions has unknown key "${key}"; expected kinds, modifiers`);
  }
  if (value['modifiers'] !== undefined && typeof value['modifiers'] !== 'boolean') throw invalid(name, 'actions.modifiers must be a boolean');
  const kinds = declaredKinds(name, 'actions.kinds', value['kinds'], KNOWN_LOCATOR_ACTION_KINDS);
  return Object.freeze(value['modifiers'] === true ? { kinds, modifiers: true } : { kinds });
}

/** Validates `pointerActions`: `{ kinds }`. */
function declaredPointerActions(name: string, value: unknown): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw invalid(name, 'pointerActions must be an object: { kinds }');
  for (const key of Object.keys(value)) {
    if (key !== 'kinds') throw invalid(name, `pointerActions has unknown key "${key}"; expected kinds`);
  }
  return Object.freeze({ kinds: declaredKinds(name, 'pointerActions.kinds', value['kinds'], POINTER_ACTION_KINDS) });
}

/**
 * The spec `defineEngine` takes: an engine whose `platform` and `extend`
 * carry the literal types the handle keeps. `Handle` is inferred from what
 * `start().open()` resolves to, `WorkerData` from `prepare`, and `Context`
 * from what `extend` puts on the test's `context`.
 */
export type EngineSpec<Handle extends EngineDisposable, WorkerData, Platform extends string, Context extends object> = Omit<
  Engine<Handle, WorkerData>,
  'platform' | 'extend'
> & {
  readonly platform: Platform;
  extend?(handle: Handle, step: EngineStepFactory, screen: Screen): EngineExtension<Context>;
};

/** The capabilities an engine's members grant, checked for the members each one needs. */
function capabilitiesOf(name: string, spec: Engine<EngineDisposable, unknown>): Set<EngineCapability> {
  const capabilities = new Set<EngineCapability>();
  const needsObservation = (member: string, why: string): void => {
    if (!capabilities.has('observation')) throw invalid(name, `declares ${member} without observe: ${why}`);
  };
  if (spec.observe !== undefined) capabilities.add('observation');
  if (spec.readStyle !== undefined) {
    needsObservation('readStyle', 'style targets are observation refs');
    capabilities.add('computed-style');
  }
  if (spec.perform !== undefined) {
    needsObservation('perform', 'action targets are observation refs');
    if (spec.actions === undefined) throw invalid(name, 'declares perform without actions: list the action kinds the surface honors');
    capabilities.add('actions');
  } else if (spec.actions !== undefined) {
    throw invalid(name, 'declares actions without perform');
  }
  if (spec.locate !== undefined) {
    needsObservation('locate', 'located nodes share the observation id space');
    capabilities.add('location');
  }
  if (spec.measureViewportIntersection !== undefined) {
    if (!capabilities.has('location')) throw invalid(name, 'declares measureViewportIntersection without locate: it measures located nodes');
    capabilities.add('viewport-intersection');
  }
  if (spec.performAt !== undefined) {
    needsObservation('performAt', 'a point is read off the observation pixels');
    if (spec.pointerActions === undefined) throw invalid(name, 'declares performAt without pointerActions: list the pointer action kinds the surface honors');
    capabilities.add('pointer');
  } else if (spec.pointerActions !== undefined) {
    throw invalid(name, 'declares pointerActions without performAt');
  }
  if (spec.keyboard !== undefined) {
    needsObservation('keyboard', 'the focused field is read off the observation');
    capabilities.add('keyboard');
  }
  if (spec.screens !== undefined) {
    needsObservation('screens', 'a screen is something to read');
    capabilities.add('screens');
  }
  if (spec.storage !== undefined) capabilities.add('storage');
  if (spec.artifacts !== undefined) capabilities.add('artifacts');
  return capabilities;
}

/**
 * Validates an engine and computes its capability set.
 *
 * The handle is assembled member by member from the known keys, reading
 * through the prototype chain and binding every function to the spec, so a
 * class instance (own state fields included) is as valid a body as a literal.
 */
export function defineEngine<Handle extends EngineDisposable, WorkerData = undefined, Platform extends string = string, Context extends object = {}>(
  declared: EngineSpec<Handle, WorkerData, Platform, Context>,
): EngineHandle<Handle, WorkerData, Platform, Context> {
  const spec = declared as Engine<EngineDisposable, unknown>;
  if (typeof spec !== 'object' || spec === null) {
    throw new ConfigurationError('INVALID_CONFIG', 'defineEngine requires an engine object');
  }
  if (typeof spec.name !== 'string' || spec.name.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'engine.name must be a non-empty string');
  }
  const name = spec.name;
  if (typeof spec.version !== 'string' || spec.version.trim() === '') {
    throw invalid(name, 'version must be a non-empty string; it is recorded in reports and keys saved sessions');
  }
  if (spec.spiVersion !== ENGINE_SPI_VERSION) {
    throw invalid(name, `declares spiVersion ${String(spec.spiVersion)}; this runner supports ${ENGINE_SPI_VERSION}`);
  }
  if (typeof spec.platform !== 'string' || spec.platform.trim() === '') {
    throw invalid(name, 'platform must be a non-empty string: the platform label the engine drives, such as web, ios, or android');
  }
  // A literal's unknown key is a misspelling or a misplaced tool; a class
  // instance's own fields are its state, so only literals are checked.
  if (Object.getPrototypeOf(spec) === Object.prototype) {
    const known: readonly string[] = KNOWN_KEYS;
    for (const key of Object.keys(spec)) {
      if (!known.includes(key)) throw invalid(name, `unknown key "${key}" - tools belong on the agent or in extend().agentTools, not the engine`);
    }
  }
  for (const member of FUNCTION_MEMBERS) {
    if (spec[member] !== undefined && typeof spec[member] !== 'function') throw invalid(name, `${member} must be a function`);
  }
  if (spec.start === undefined) throw invalid(name, 'start must be a function: it opens the worker every handle is opened on');

  const capabilities = capabilitiesOf(name, spec);
  const handle: Record<string, unknown> = {
    name,
    version: spec.version,
    spiVersion: spec.spiVersion,
    platform: spec.platform,
  };
  for (const member of FUNCTION_MEMBERS) {
    const fn = spec[member];
    if (fn !== undefined) handle[member] = (fn as (...args: unknown[]) => unknown).bind(spec);
  }
  if (spec.actions !== undefined) handle['actions'] = declaredActions(name, spec.actions);
  if (spec.pointerActions !== undefined) handle['pointerActions'] = declaredPointerActions(name, spec.pointerActions);
  if (spec.keyboard !== undefined) handle['keyboard'] = group(name, 'keyboard', spec.keyboard, ['type', 'press']);
  if (spec.screens !== undefined) handle['screens'] = group(name, 'screens', spec.screens, ['list', 'focus', 'close']);
  if (spec.storage !== undefined) handle['storage'] = group(name, 'storage', spec.storage, ['get', 'set']);
  if (spec.artifacts !== undefined) {
    const artifacts = group(name, 'artifacts', spec.artifacts, ['screenshot']);
    if ((artifacts['startVideo'] === undefined) !== (artifacts['stopVideo'] === undefined)) {
      throw invalid(name, 'artifacts.startVideo and stopVideo must be declared together');
    }
    handle['artifacts'] = artifacts;
  }

  // oxlint-disable-next-line e2e/no-chained-type-assertions -- assembled key by key above, so the record is an Engine by construction
  return Object.freeze({
    ...handle,
    [engineBrand]: true as const,
    capabilities,
  }) as unknown as EngineHandle<Handle, WorkerData, Platform, Context>;
}

/** True for a defineEngine-branded handle, across realms. */
export function isEngineHandle(value: unknown): value is EngineHandle {
  return typeof value === 'object' && value !== null && (value as Record<PropertyKey, unknown>)[engineBrand] === true;
}
