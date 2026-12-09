/**
 * Tracks which config file produced a loaded config object, so
 * `createTest(config)` can reject mismatched `--config` runs during
 * collection without evaluating the config file twice.
 */

import type { ResolvedConfig } from '@e2e-dev/core/lib/config/resolve';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';

/** Active config paths passed into module collection for `createTest(config)` checks. */
export interface ActiveConfigContext {
  readonly configPath: string | undefined;
  readonly projectRoot: string;
}

/** Source file each loaded config object came from, shared across copies of `e2e` in one process. */
const configSourcesSlot = realmSlot<WeakMap<object, string>>('e2e.config-sources.v1');
const configSources = configSourcesSlot.get(globalThis) ?? new WeakMap<object, string>();
configSourcesSlot.set(globalThis, configSources);

/** Records the absolute file path that produced `config`. */
export function recordConfigSource(config: unknown, filePath: string): void {
  if (typeof config === 'object' && config !== null) configSources.set(config, filePath);
}

/** Returns the recorded source file of `config`, if known. */
export function configSourceOf(config: unknown): string | undefined {
  return typeof config === 'object' && config !== null ? configSources.get(config) : undefined;
}

/** Reads the active config paths directly from `ResolvedConfig`'s plain fields. */
export function activeConfigFrom(config: Pick<ResolvedConfig, 'configPath' | 'projectRoot'>): ActiveConfigContext {
  return { configPath: config.configPath, projectRoot: config.projectRoot };
}
