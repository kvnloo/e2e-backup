import net from 'node:net';
import { ConfigurationError, errorMessage, InfrastructureError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError, withAbort, withTimeout } from '@e2e-dev/core/lib/internal/time';
import { printableUrl } from '@e2e-dev/core/lib/internal/urls';
import { checkLog, commandArgs, DEFAULT_STARTUP_TIMEOUT_MS, returnedEnv } from '../config/command.ts';
import { isCiMode } from '../config/project.ts';
import type { ServerSpec } from '../config/server.ts';
import type { ServerValue, ServiceNeeds, ServiceStartContext } from '../types/services.ts';
import { ManagedProcess } from './managed-process.ts';

export async function* runServer(
  spec: ServerSpec,
  { signal, services, projectRoot, env, notice, fail }: ServiceStartContext<ServiceNeeds>,
): AsyncGenerator<ServerValue, void, undefined> {
  checkLog(spec.log, 'server()', projectRoot);
  const port = spec.port ?? (await freePort(spec.host));
  const url = serverUrl(spec.host, port);
  const { args: configuredArgs, env: configured } = spec;
  const timeoutMs = spec.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const args = typeof configuredArgs === 'function'
    ? await called(() => configuredArgs({ port, services }), 'server() args', timeoutMs, deadline, signal)
    : configuredArgs;
  if (signal.aborted) return;
  const childEnv = typeof configured === 'function'
    ? await called(() => configured({ port, services }), 'server() env', timeoutMs, deadline, signal)
    : configured;
  if (signal.aborted) return;
  const checkedArgs = typeof configuredArgs === 'function' ? commandArgs(args, 'server() args') : configuredArgs;
  const checkedEnv = typeof configured === 'function' ? returnedEnv(childEnv, 'server()') : configured;
  const readyUrl = readyPathUrl(spec.readyPath, url);
  const server = new ManagedProcess('the server', { ...spec, args: checkedArgs, env: checkedEnv }, projectRoot, readyUrl, {
    ci: isCiMode(env),
    env,
    notice,
    unexpectedExit: fail,
  });
  let ready = false;
  try {
    const result = await server.start(signal);
    if (signal.aborted) return;
    if (result !== 'reused') {
      notice(`listening at ${printableUrl(url)}`);
    } else if (typeof configured === 'function') {
      notice(`the process at ${printableUrl(readyUrl)} didn't get the variables from its env function. Restart it with them, or give fixed ports to the services it uses`);
    }
    ready = true;
    yield { url, port };
  } finally {
    await server.stop(ready ? signal : undefined);
  }
}

function readyPathUrl(readyPath: string, url: string): string {
  const base = new URL(url);
  const resolved = new URL(readyPath, base);
  if (resolved.origin !== base.origin) {
    throw new ConfigurationError('INVALID_CONFIG', `server() readyPath must stay on the server's origin (${base.origin})`);
  }
  return resolved.href;
}

function bindHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function serverUrl(host: string, port: number): string {
  let target = bindHost(host);
  if (target === '0.0.0.0') target = '127.0.0.1';
  else if (target === '::') target = '::1';
  const bracketed = target.includes(':') ? `[${target}]` : target;
  return `http://${bracketed}:${port}`;
}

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

function callbackFailure(cause: unknown, what: string): Error {
  if (isE2EError(cause) && cause.category !== 'test') return cause;
  return new ConfigurationError('INVALID_CONFIG', `${what} threw: ${errorMessage(cause)}`, { cause });
}

async function called(call: () => unknown, what: string, timeoutMs: number, deadline: number, signal: AbortSignal): Promise<unknown> {
  try {
    return await withTimeout(
      withAbort(Promise.resolve().then(call), signal, cancelledError),
      Math.max(deadline - Date.now(), 0),
      () => new InfrastructureError('APP_UNREACHABLE', `${what} didn't return within ${timeoutMs} ms`),
    );
  } catch (cause) {
    if (signal.aborted) return undefined;
    throw callbackFailure(cause, what);
  }
}
