/** Starts and stops the process behind a `server()` service. */

import net from 'node:net';
import { ConfigurationError, errorMessage, InfrastructureError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError, withAbort, withTimeout } from '@e2e-dev/core/lib/internal/time';
import { printableUrl } from '@e2e-dev/core/lib/internal/urls';
import { commandArgs, DEFAULT_STARTUP_TIMEOUT_MS, returnedEnv } from '../config/command.ts';
import type { ServerSpec } from '../config/server.ts';
import type { ServerValue, ServiceNeeds, ServiceStartContext } from '../types/services.ts';
import { ManagedProcess } from './managed-process.ts';

/** What the runner tells a server about the run it starts in. */
export interface ServerRuntime {
  readonly projectRoot: string;
  /** CI mode, where `reuseExisting` is ignored. */
  readonly ci: boolean;
  /** The environment `inheritEnv` copies from. */
  readonly env: NodeJS.ProcessEnv;
  readonly notice?: ((message: string) => void) | undefined;
  /** A server exited on its own after it was ready. */
  readonly onUnexpectedExit?: ((service: string, cause: InfrastructureError) => void) | undefined;
}

/** Yield the server's address once it answers. Resuming the generator stops its process group. */
export async function* startServer(
  name: string,
  spec: ServerSpec,
  runtime: ServerRuntime,
  { services, signal }: ServiceStartContext<ServiceNeeds>,
  force: AbortSignal,
  onReuse: () => void,
): AsyncGenerator<ServerValue, void, undefined> {
  const label = `service "${name}"`;
  const port = spec.port ?? (await freePort(spec.host));
  const url = serverUrl(spec.host, port);
  const { args: configuredArgs, env: configured } = spec;
  const args = typeof configuredArgs === 'function' ? builtArgs(() => configuredArgs({ port, services }), label) : configuredArgs;
  const env = typeof configured === 'function'
    ? await resolveEnv(() => configured({ port, services }), label, spec.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS, signal)
    : configured;
  if (signal.aborted) return;
  const readyUrl = readyPathUrl(spec.readyPath, url, label);
  const server = new ManagedProcess(label, { ...spec, args, env }, runtime.projectRoot, readyUrl, {
    ...runtime,
    unexpectedExit: (cause) => runtime.onUnexpectedExit?.(name, cause),
  });
  try {
    const result = await server.start(signal, force);
    if (signal.aborted) return;
    if (result === 'reused') {
      onReuse();
      if (typeof configured === 'function') {
        runtime.notice?.(`${label}: the process at ${printableUrl(readyUrl)} didn't get the variables from its env function. Restart it with them, or give fixed ports to the services it uses`);
      }
    }
    yield { url, port };
  } finally {
    await server.stop(force);
  }
}

/** Resolves `readyPath` against `url`, ensuring it stays on the server's own origin. */
function readyPathUrl(readyPath: string, url: string, label: string): string {
  const base = new URL(url);
  const resolved = new URL(readyPath, base);
  if (resolved.origin !== base.origin) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} readyPath must stay on the server's origin (${base.origin})`);
  }
  return resolved.href;
}

/** A socket's bind address has no IPv6 URL brackets. */
function bindHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** `http://<host>:<port>`, mapping wildcard bind hosts (`0.0.0.0`, `::`) to loopback and bracketing IPv6. */
function serverUrl(host: string, port: number): string {
  let target = bindHost(host);
  if (target === '0.0.0.0') target = '127.0.0.1';
  else if (target === '::') target = '::1';
  const bracketed = target.includes(':') ? `[${target}]` : target;
  return `http://${bracketed}:${port}`;
}

/** A free TCP port on `host`, picked by the system. */
async function freePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (cause) => reject(new InfrastructureError('SERVICE_START_FAILED', `no free port on ${host}: ${errorMessage(cause)}`, { cause })));
    probe.listen(0, bindHost(host), () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => (port > 0 ? resolve(port) : reject(new InfrastructureError('SERVICE_START_FAILED', `no free port on ${host}`))));
    });
  });
}

/** A callback's own failure is the config's; an infrastructure error it raised keeps its code. */
function callbackFailure(cause: unknown, what: string): Error {
  if (isE2EError(cause) && cause.category !== 'test') return cause;
  return new ConfigurationError('INVALID_CONFIG', `${what} threw: ${errorMessage(cause)}`, { cause });
}

/** The list an `args` function returns, checked. */
function builtArgs(call: () => unknown, label: string): readonly string[] {
  let value: unknown;
  try {
    value = call();
  } catch (cause) {
    throw callbackFailure(cause, `${label} args`);
  }
  return commandArgs(value, `${label} args`);
}

/** The variables an `env` function returns, checked, within the startup budget. */
async function resolveEnv(
  call: () => unknown,
  label: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Readonly<Record<string, string>> | undefined> {
  let value: unknown;
  try {
    value = await withTimeout(
      withAbort(Promise.resolve().then(call), signal, cancelledError),
      timeoutMs,
      () => new InfrastructureError('APP_UNREACHABLE', `${label} env didn't return within ${timeoutMs} ms`),
    );
  } catch (cause) {
    if (signal.aborted) return undefined;
    throw callbackFailure(cause, `${label} env`);
  }
  return signal.aborted ? undefined : returnedEnv(value, label);
}
