import { isIP } from 'node:net';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { isRecord, obj } from '@e2e-dev/core/lib/internal/objects';
import { isPlainObject, rejectUnknownKeys } from '@e2e-dev/core/lib/internal/options';
import { MAX_TIMER_MS } from '@e2e-dev/core/lib/internal/time';
import { describeValue, optionalBoolean, timerMs } from '@e2e-dev/core/lib/config/validate';
import type { AutoStartOf, NeedsOf, ServerOptions, ServerValue, Service, ServiceDeclaration, ServiceNeeds } from '../types/services.ts';
import { runServer } from '../run/server-process.ts';
import { commandArgs, DEFAULT_SHUTDOWN_TIMEOUT_MS, DEFAULT_STARTUP_TIMEOUT_MS, envVariables, inheritPattern } from './command.ts';

const SERVICE_MARGIN_MS = 5_000;

export type ServerSpec = ReturnType<typeof checkServer>;

const SERVER_KEYS: readonly string[] = Object.keys({
  executable: true,
  args: true,
  cwd: true,
  env: true,
  inheritEnv: true,
  port: true,
  host: true,
  readyPath: true,
  startupTimeout: true,
  shutdownTimeout: true,
  log: true,
  reuseExisting: true,
  autoStart: true,
  needs: true,
} satisfies Record<keyof ServerOptions, true>);

/**
 * A service that spawns `executable` on a port, waits until its readiness URL
 * answers 200 through 499, and yields `{ url, port }`. Without `port`, each run
 * picks a free one, so two runs of one config never share a server while the
 * targets of one run do. The process group stops after the engines that use
 * it, and an unexpected exit fails the targets that depend on it.
 */
export function server<
  AutoStart extends boolean | undefined = true,
  Needs extends ServiceNeeds | undefined = {},
>(
  options: ServerOptions<NoInfer<AutoStartOf<AutoStart>>, NoInfer<NeedsOf<Needs>>> &
    ServiceDeclaration<AutoStart, Needs> &
    ({} extends NoInfer<NeedsOf<Needs>> ? unknown : { readonly needs: unknown }),
): Service<ServerValue, NoInfer<AutoStartOf<AutoStart>>, NoInfer<NeedsOf<Needs>>>;
export function server(options: ServerOptions<boolean, ServiceNeeds>): Service<ServerValue, boolean, ServiceNeeds> {
  const spec = checkServer(options);
  const shutdown = spec.shutdownTimeout ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  return {
    ...obj({ autoStart: options.autoStart, needs: options.needs }),
    startupTimeout: Math.min((spec.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS) * 2 + shutdown + SERVICE_MARGIN_MS, MAX_TIMER_MS),
    shutdownTimeout: Math.min(shutdown + SERVICE_MARGIN_MS, MAX_TIMER_MS),
    start: (context) => runServer(spec, context),
  };
}

function checkServer(options: ServerOptions<boolean, ServiceNeeds>) {
  const label = 'server()';
  if (!isRecord(options)) throw new ConfigurationError('INVALID_CONFIG', `${label} needs an options object, like server({ executable: 'pnpm', args: ['dev'], port: 3000 })`);
  rejectUnknownKeys(label, options, SERVER_KEYS);
  const { executable, args, cwd, env, inheritEnv, port, host = '127.0.0.1', readyPath = '/', startupTimeout, shutdownTimeout, log, reuseExisting, autoStart, needs } = options;
  if (typeof executable !== 'string' || executable.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.executable is required, like 'pnpm'`);
  }
  if (args !== undefined && typeof args !== 'function' && !Array.isArray(args)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.args must be an array of strings or a function of { port, services } that returns one`);
  }
  const fixedArgs = Array.isArray(args) ? commandArgs(args, `${label}.args`) : args;
  if (env !== undefined && typeof env !== 'function' && !isRecord(env)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.env must be an object of variable names to strings, or a function that returns one`);
  }
  const fixedEnv = env === undefined || typeof env === 'function' ? env : envVariables(env, `${label}.env`);
  if (inheritEnv !== undefined && !Array.isArray(inheritEnv)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.inheritEnv must be an array of variable names`);
  }
  const inherit = inheritEnv?.map((entry: unknown, index) => inheritPattern(entry, `${label}.inheritEnv[${index}]`));
  if (cwd !== undefined && typeof cwd !== 'string') throw new ConfigurationError('INVALID_CONFIG', `${label}.cwd must be a string`);
  if (port !== undefined && !isPortNumber(port)) {
    const zero = port === 0 ? '; omit port to have each run pick a free one' : '';
    throw new ConfigurationError('INVALID_CONFIG', `${label}.port must be an integer from 1 through 65535, got ${describeValue(port)}${zero}`);
  }
  if (!isHost(host)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.host must be a host name or IP address without a port, like '127.0.0.1', got ${describeValue(host)}`);
  }
  if (typeof readyPath !== 'string' || !readyPath.startsWith('/') || readyPath.startsWith('//')) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.readyPath must be a path starting with a single /, got ${describeValue(readyPath)}`);
  }
  timerMs(startupTimeout, `${label}.startupTimeout`);
  timerMs(shutdownTimeout, `${label}.shutdownTimeout`);
  if (log !== undefined && (typeof log !== 'string' || log.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.log must be a non-empty path`);
  }
  optionalBoolean(reuseExisting, `${label}.reuseExisting`);
  if (reuseExisting === true && port === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.reuseExisting needs a fixed port: without one, each run picks a new port, where no process runs yet`);
  }
  optionalBoolean(autoStart, `${label}.autoStart`);
  if (needs !== undefined && !isPlainObject(needs)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label}.needs must be an object of services, like needs: { backend }, got ${describeValue(needs)}`);
  }
  if (port === undefined && typeof args !== 'function' && typeof env !== 'function') {
    throw new ConfigurationError('INVALID_CONFIG', `${label} without a fixed port picks a free one each run. Pass it to the process with an args or env function, like args: ({ port }) => ['dev', '--port', String(port)], or set port`);
  }
  return Object.freeze(
    obj({
      executable,
      args: fixedArgs,
      cwd,
      env: fixedEnv,
      inheritEnv: inherit === undefined ? undefined : Object.freeze(inherit),
      port,
      host,
      readyPath,
      startupTimeout,
      shutdownTimeout,
      log,
      reuseExisting,
    }),
  );
}

function isPortNumber(port: unknown): boolean {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65_535;
}

const HOST_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i;

function isHost(host: unknown): host is string {
  if (typeof host !== 'string') return false;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare.includes(':')) return isIP(bare) === 6;
  if (bare !== host) return false;
  const labels = host.split('.');
  if (/^(?:\d+|0x[0-9a-f]*)$/i.test(labels.at(-1) ?? '')) return isIP(host) === 4;
  return host.length <= 253 && labels.every((part) => HOST_LABEL.test(part));
}
