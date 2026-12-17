import type { Engine } from '../engine/index.ts';
import { ConfigurationError } from '../internal/errors.ts';
import { describeValue } from './validate.ts';

export interface ResolvedTarget {
  readonly name: string;
  readonly platform: string;
  /** The engine that drives the target, as the config declared it. */
  readonly engine: Engine;
  readonly identity?: string;
  readonly environment: 'test' | 'staging' | 'production';
  readonly unreachableHint?: string;
}

/** Cache and storage identity settings shared by runner targets and standalone launches. */
export function resolveTargetIdentity(
  { identity, environment = 'test' }: { identity?: string | undefined; environment?: ResolvedTarget['environment'] | undefined },
  name?: string,
): Pick<ResolvedTarget, 'identity' | 'environment'> {
  const where = name === undefined ? 'launch' : `target "${name}"`;
  if (identity !== undefined && (typeof identity !== 'string' || identity.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `${where} identity must be a non-empty string`);
  }
  if (environment !== 'test' && environment !== 'staging' && environment !== 'production') {
    const allowed = name === undefined ? 'test, staging or production' : `one of test, staging, production, got ${describeValue(environment)}`;
    throw new ConfigurationError('INVALID_CONFIG', `${where} environment must be ${allowed}`);
  }
  return identity === undefined ? { environment } : { identity, environment };
}

/** A safe artifact path segment: the filename alphabet, and never `.` or `..`, which would name a directory's self or parent. */
export const TARGET_NAME_PATTERN = /^(?!\.+$)[A-Za-z0-9_.-]+$/;

/** A target's name: its own, else its engine's platform, so one unnamed target per platform needs none. */
export function targetName(target: { readonly name?: unknown }, platform: string): unknown {
  return target.name === undefined ? platform : target.name;
}
