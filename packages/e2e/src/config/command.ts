import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { insideProjectRoot } from '@e2e-dev/core/lib/internal/paths';
import { isSecret } from '@e2e-dev/core/lib/secrets';
import { describeValue } from '@e2e-dev/core/lib/config/validate';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import type { ServerOptions } from '../types/services.ts';

export const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

export type SpawnedCommand = Readonly<Pick<ServerOptions, 'executable' | 'cwd' | 'inheritEnv' | 'startupTimeout' | 'shutdownTimeout' | 'log' | 'reuseExisting'>> & {
  readonly args?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
};

function commandString(value: unknown, label: string): string {
  if (typeof value === 'string') {
    if (value.includes('{port}')) {
      throw new ConfigurationError('INVALID_CONFIG', `${label} uses {port}, which is not a placeholder; build it with a function of { port }, like args: ({ port }) => ['dev', '--port', String(port)]`);
    }
    return value;
  }
  if (isSecret(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a string, got secrets.get(${JSON.stringify(value.name)}): a command takes the value itself, read from process.env`,
    );
  }
  throw new ConfigurationError('INVALID_CONFIG', `${label} must be a string, got ${describeValue(value)}`);
}

export function commandArgs(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) throw new ConfigurationError('INVALID_CONFIG', `${label} must return an array of strings`);
  return Object.freeze(value.map((arg: unknown, index) => commandString(arg, `${label}[${index}]`)));
}

export function inheritPattern(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new ConfigurationError('INVALID_CONFIG', `${label} must be a string, got ${describeValue(value)}`);
  if (value === '*') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} cannot be "*": it would pass every variable to the app, model keys included; list the names or prefixes it needs`,
    );
  }
  if (!/^[^*=\s]+\*?$/.test(value)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${label} must be a variable name or a prefix ending in * (such as "STRIPE_*"), got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function envVariables(env: Readonly<Record<string, unknown>>, label: string): Readonly<Record<string, string>> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(env)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, commandString(entry, `${label}.${key}`)]),
    ),
  );
}

export function checkLog(log: string | undefined, label: string, projectRoot: string): void {
  if (log !== undefined && !insideProjectRoot(projectRoot, path.resolve(projectRoot, log))) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.log must be a file inside the project root, got ${JSON.stringify(log)}`);
  }
}

export function returnedEnv(returned: unknown, label: string): Readonly<Record<string, string>> {
  if (!isPlainObject(returned)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} env must return an object of variable names to strings, like { PORT: '3000' }, got ${typeof returned === 'string' ? 'a string' : describeValue(returned)}`);
  }
  return envVariables(returned, `${label} env`);
}
