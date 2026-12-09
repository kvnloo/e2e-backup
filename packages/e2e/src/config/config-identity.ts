/**
 * Tracks which source file produced a config object and which raw config object
 * backs a `ResolvedConfig`, so `createTest(config)` can reject mismatched
 * configs during collection and name both files.
 */

import { fileURLToPath } from 'node:url';
import type { ResolvedConfig } from '@e2e-dev/core/lib/config/resolve';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import type { E2EConfig } from '../run-types.ts';

/** Active config metadata passed into module collection for `createTest(config)` checks. */
export interface ActiveConfigContext {
  readonly raw: E2EConfig;
  readonly configPath: string | undefined;
  readonly projectRoot: string;
}

/** Source file each config object came from, shared across copies of `e2e` in one process. */
const configSourcesSlot = realmSlot<WeakMap<object, string>>('e2e.config-sources.v1');
const configSources = configSourcesSlot.get(globalThis) ?? new WeakMap<object, string>();
configSourcesSlot.set(globalThis, configSources);

/**
 * Own enumerable symbol carrying `ActiveConfigContext` directly on a
 * `ResolvedConfig`, so shallow clones (`{ ...resolveConfig(...), configPath }`
 * in `mcp/config.ts` or `assignPorts`) preserve it without dropping the
 * `createTest(config)` mismatch guard, while `Object.keys` and `JSON.stringify`
 * ignore it. Shared across copies of `e2e` via `Symbol.for`.
 */
const ACTIVE_CONFIG_SYMBOL = Symbol.for('e2e.active-config.v1');

type TaggedResolvedConfig = ResolvedConfig & { [ACTIVE_CONFIG_SYMBOL]?: ActiveConfigContext };

/** Records the absolute file path that produced `config`. */
export function recordConfigSource(config: object, filePath: string): void {
  configSources.set(config, filePath);
}

/** Returns the recorded source file of `config`, if known. */
export function configSourceOf(config: object): string | undefined {
  return configSources.get(config);
}

/** Associates a resolved config with its raw export and paths. */
export function recordResolvedConfig(resolved: ResolvedConfig, active: ActiveConfigContext): void {
  (resolved as TaggedResolvedConfig)[ACTIVE_CONFIG_SYMBOL] = active;
}

/** Returns the active config context for `resolved`, if recorded. */
export function activeConfigOf(resolved: ResolvedConfig): ActiveConfigContext | undefined {
  return (resolved as TaggedResolvedConfig)[ACTIVE_CONFIG_SYMBOL];
}

/**
 * Returns the file path of the direct caller outside `skipFrame`, or undefined
 * when the runtime exposes no usable stack frame. Used by `defineConfig` so
 * mismatched `createTest(config)` errors can name the imported config file.
 */
export function callerFileOutside(skipFrame: (...args: never[]) => unknown): string | undefined {
  const stack = { stack: '' };
  const capture = Error.captureStackTrace;
  if (typeof capture !== 'function') return undefined;
  const previous = Error.prepareStackTrace;
  let frameFile: string | undefined;
  try {
    Error.prepareStackTrace = (_error, sites) => {
      for (const site of sites) {
        const name = site.getFileName();
        if (name === null || name === undefined || name === '') continue;
        if (name.startsWith('node:') || name.startsWith('internal/')) continue;
        frameFile = name;
        break;
      }
      return '';
    };
    capture(stack, skipFrame);
    void stack.stack;
  } catch {
    return undefined;
  } finally {
    Error.prepareStackTrace = previous;
  }
  if (frameFile === undefined) return undefined;
  const bare = frameFile.split('?')[0]!.split('#')[0]!;
  if (!bare.startsWith('file:')) return bare;
  try {
    return fileURLToPath(bare);
  } catch {
    return undefined;
  }
}
