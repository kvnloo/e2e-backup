/**
 * Local IPC client for `e2e session`: locates or spawns the detached session
 * daemon for a scope, authenticates with the daemon's bearer token, sends one
 * typed request, streams progress notices, and forwards `SIGINT` as a cancel frame.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigurationError, E2EError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { cancelledError } from '@e2e-dev/core/lib/internal/time';
import { isLockFresh, isSocketListening, parseLine, readSocketLines } from '../../internal/local-socket.ts';
import type { SessionInfo } from '../info.ts';
import {
  ensureSessionDir,
  findDaemonBySession,
  listDaemonMetas,
  pruneStaleMeta,
  readDaemonMeta,
  resolveSessionScope,
  sessionAddress,
  type DaemonMeta,
  type SessionAddress,
} from './socket.ts';
import {
  ClientHello,
  DaemonReply,
  REPLY_SCHEMAS,
  SESSION_PROTOCOL,
  type DaemonReplyMap,
  type DaemonRequest,
  type DaemonRequestMap,
  type RequestKind,
} from './wire.ts';

const CONNECT_POLL_MS = 50;
const BOOT_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 2_000;
/** How long a daemon may take to answer `hello`; a tool call after it is never bounded by this. */
const HANDSHAKE_TIMEOUT_MS = 5_000;

/** Failures from a daemon that went away before it took the request, so asking another daemon cannot run anything twice. */
const unreached = new WeakSet<Error>();

function unreachedDaemon<T extends Error>(error: T): T {
  unreached.add(error);
  return error;
}

/**
 * Whether `cause` says the request never reached a live daemon: it exited,
 * was shutting down, or lost the claim to a peer before it took the request.
 */
export function daemonUnreached(cause: unknown): boolean {
  return cause instanceof Error && unreached.has(cause);
}

export interface EnsureDaemonOptions {
  /** The CLI's version, sent in the `hello` that checks a running daemon. */
  readonly version: string;
  readonly cwd: string;
  readonly scope: string;
  readonly configPath?: string | undefined;
  readonly maxSessions?: number | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly cliEntry?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface RequestOptions {
  readonly onNotice?: ((level: 'info' | 'warning' | 'error', message: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * What an authenticated `hello` says about a daemon: `ready` answers (or
 * refuses for a reason its next request reports, such as another protocol),
 * `denied` refused the metadata's token because another daemon now owns the
 * socket, `retiring` is shutting down, `gone` refused or dropped the
 * connection, and `unresponsive` accepted it but never answered.
 */
type DaemonProbe = 'ready' | 'denied' | 'retiring' | 'gone' | 'unresponsive';

/** Sends one authenticated `hello` to `meta` and reports what came back, within `HANDSHAKE_TIMEOUT_MS`. */
function probeDaemon(meta: DaemonMeta, version: string): Promise<DaemonProbe> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (probe: DaemonProbe): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(probe);
    };
    const timer = setTimeout(() => finish('unresponsive'), HANDSHAKE_TIMEOUT_MS);
    const socket = net.connect(meta.socket, () => {
      const hello: ClientHello = { type: 'hello', protocol: SESSION_PROTOCOL, version, token: meta.token };
      socket.write(`${JSON.stringify(hello)}\n`);
    });
    socket.on('error', () => finish('gone'));
    socket.once('close', () => finish('gone'));
    readSocketLines(socket, (line) => {
      if (line === '') return true;
      const reply = parseLine(line, DaemonReply);
      if (reply?.type === 'error' && reply.code === 'POLICY_DENIED') finish('denied');
      else if (reply?.type === 'error' && reply.code === 'SESSION_OPEN') finish('retiring');
      else finish('ready');
      return false;
    });
  });
}

/**
 * The daemon `address.meta` names once it answers an authenticated `hello`.
 * Waits out a daemon that is shutting down, and rereads the metadata when the
 * socket's owner refuses its token (a replacement took the socket after the
 * metadata was read). Returns undefined, after pruning dead metadata, when no
 * daemon serves the scope.
 */
async function findRunningDaemon(address: SessionAddress, version: string, deadline: number, signal: AbortSignal | undefined): Promise<DaemonMeta | undefined> {
  for (;;) {
    if (signal?.aborted === true) throw cancelledError();
    const meta = readDaemonMeta(address.meta);
    if (meta === undefined) return undefined;
    const probe = await probeDaemon(meta, version);
    if (probe === 'ready') return meta;
    if (probe === 'unresponsive') {
      throw new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon (pid ${meta.pid}) did not complete handshake in time`);
    }
    if (probe === 'gone') {
      pruneStaleMeta(address.meta, address.lock, meta);
      return undefined;
    }
    if (Date.now() >= deadline) {
      throw new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon (pid ${meta.pid}) was shutting down or replaced and did not settle in time`);
    }
    await sleep(CONNECT_POLL_MS);
  }
}

/**
 * Returns the live daemon for `options.scope`, spawning one if none is running.
 * Safe under concurrent `e2e session open` calls: if a racing starter wins the
 * lock, this client waits for the winning daemon to finish listening and reuses it.
 */
export async function ensureDaemon(options: EnsureDaemonOptions): Promise<{ readonly meta: DaemonMeta; readonly reused: boolean }> {
  const address = sessionAddress(options.scope, options.env);
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  const existing = await findRunningDaemon(address, options.version, deadline, options.signal);
  if (existing !== undefined) return { meta: existing, reused: true };

  const serveArgs = [
    'session',
    '__serve',
    '--scope',
    options.scope,
    '--log',
    address.log,
    ...(options.configPath === undefined ? [] : ['--config', options.configPath]),
    ...(options.maxSessions === undefined ? [] : ['--max-sessions', String(options.maxSessions)]),
  ];

  const logFd = fs.openSync(address.log, 'w', 0o600);
  const entry = options.cliEntry ?? process.argv[1]!;
  const child = spawn(process.execPath, [...process.execArgv, entry, ...serveArgs], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  fs.closeSync(logFd);

  let exitCode: number | undefined;
  let spawnError: Error | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code) => {
      exitCode = code ?? 1;
      resolve();
    });
    child.once('error', (cause) => {
      spawnError = cause;
      exitCode = 2;
      resolve();
    });
  });

  for (;;) {
    if (options.signal?.aborted === true) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process already exited.
      }
      throw cancelledError();
    }

    // A daemon writes its metadata only once it listens, under the scope lock.
    const meta = readDaemonMeta(address.meta);
    if (meta !== undefined && (await probeDaemon(meta, options.version)) === 'ready') {
      child.unref();
      if (meta.pid !== child.pid) {
        // Another concurrent starter won the claim; remove our temporary log once our child exits.
        void exited.then(() => fs.rmSync(address.log, { force: true }));
        return { meta, reused: true };
      }
      return { meta, reused: false };
    }

    if (exitCode !== undefined) {
      const winner = readDaemonMeta(address.meta);
      if (winner !== undefined && (await probeDaemon(winner, options.version)) === 'ready') {
        fs.rmSync(address.log, { force: true });
        return { meta: winner, reused: true };
      }
      // Keep polling ONLY while a live peer is actively claiming (fresh lock) or still serving.
      // A stale lock or genuine crash fails immediately instead of waiting out BOOT_TIMEOUT_MS.
      const peerBooting = spawnError === undefined && (isLockFresh(address.lock) || (winner !== undefined && (await isSocketListening(winner.socket))));
      if (!peerBooting) {
        const log = readAndRemoveLog(address.log).trim();
        if (spawnError === undefined && log.includes('RUNNER_BUSY')) {
          const busy = new ConfigurationError('RUNNER_BUSY', log);
          // With no lock left behind, it lost the claim to a peer that has since stopped too; a stale lock stays until someone removes it.
          throw fs.existsSync(address.lock) ? busy : unreachedDaemon(busy);
        }
        const detail = spawnError !== undefined ? spawnError.message : log;
        if (detail === '') {
          const quit = new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon exited with code ${exitCode} before listening`);
          // A clean exit removes its log: it listened and stopped before this client reached it, as when a peer's failed open emptied it.
          throw exitCode === 0 ? unreachedDaemon(quit) : quit;
        }
        throw new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon failed to start:\n${detail}`);
      }
    }

    if (Date.now() >= deadline) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
      const log = readAndRemoveLog(address.log);
      throw new InfrastructureError(
        'SESSION_DAEMON_FAILED',
        log.trim() === '' ? 'session daemon did not start in time' : `session daemon did not start in time:\n${log.trim()}`,
      );
    }

    await (exitCode === undefined ? Promise.race([exited, sleep(CONNECT_POLL_MS)]) : sleep(CONNECT_POLL_MS));
  }
}

function readAndRemoveLog(logPath: string): string {
  try {
    return fs.readFileSync(logPath, 'utf8');
  } catch {
    return '';
  } finally {
    fs.rmSync(logPath, { force: true });
  }
}

/**
 * Finds the live daemon for a command (`tools`, `call`, `close`, `list`).
 * When `session` is provided, checks the current scope first and falls back
 * to scanning the session directory so `--session <id>` works from any folder.
 */
export async function resolveLiveDaemon(options: {
  readonly cwd: string;
  readonly configPath?: string | undefined;
  readonly session?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}): Promise<DaemonMeta | undefined> {
  const { scope } = resolveSessionScope(options.cwd, options.configPath);
  const address = sessionAddress(scope, options.env);
  const local = readDaemonMeta(address.meta);
  const localAlive = local !== undefined && (await isSocketListening(local.socket));
  if (local !== undefined && !localAlive) {
    pruneStaleMeta(address.meta, address.lock, local);
  }

  if (options.session !== undefined) {
    if (localAlive && local.sessions.includes(options.session)) return local;
    const match = findDaemonBySession(ensureSessionDir(options.env), options.session);
    if (match !== undefined) {
      if (await isSocketListening(match.meta.socket)) return match.meta;
      pruneStaleMeta(match.path, match.lock, match.meta);
    }
    return localAlive ? local : undefined;
  }

  return localAlive ? local : undefined;
}

/** Requires a running daemon for `options`, throwing `NO_SESSION` when none is open. */
export async function requireLiveDaemon(options: {
  readonly cwd: string;
  readonly configPath?: string | undefined;
  readonly session?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}): Promise<DaemonMeta> {
  const meta = await resolveLiveDaemon(options);
  if (meta === undefined) {
    throw new ConfigurationError(
      'NO_SESSION',
      options.session === undefined
        ? 'no session is open; run e2e session open first'
        : `session "${options.session}" is not open; no matching session daemon is running`,
    );
  }
  return meta;
}

/** Sends one typed request to `meta`, handling handshake, notices, and cancellation. */
export function sendDaemonRequest<K extends RequestKind>(
  meta: DaemonMeta,
  version: string,
  body: DaemonRequestMap[K] & { readonly type: K },
  options: RequestOptions = {},
): Promise<DaemonReplyMap[K]> {
  const requestId = uuidv7();
  const request = { ...body, requestId } as DaemonRequest;
  const replySchema = REPLY_SCHEMAS[body.type];

  if (options.signal?.aborted === true) {
    return Promise.reject(cancelledError());
  }

  return new Promise<DaemonReplyMap[K]>((resolve, reject) => {
    let phase: 'hello' | 'request' = 'hello';
    let settled = false;
    let cancelTimer: NodeJS.Timeout | undefined;
    const handshakeTimer = setTimeout(() => {
      finish({ err: new InfrastructureError('SESSION_DAEMON_FAILED', 'session daemon did not complete handshake in time') });
      socket.destroy();
    }, HANDSHAKE_TIMEOUT_MS);

    const socket = net.connect(meta.socket, () => {
      const hello: ClientHello = { type: 'hello', protocol: SESSION_PROTOCOL, version, token: meta.token };
      socket.write(`${JSON.stringify(hello)}\n`);
    });

    const finish = (outcome: { readonly ok: DaemonReplyMap[K] } | { readonly err: Error }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      if (cancelTimer !== undefined) clearTimeout(cancelTimer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.end();
      if ('ok' in outcome) resolve(outcome.ok);
      else reject(outcome.err);
    };

    const onAbort = (): void => {
      if (settled) return;
      if (phase === 'request' && !socket.destroyed && !socket.writableEnded) {
        socket.write(`${JSON.stringify({ type: 'cancel', requestId } satisfies DaemonRequest)}\n`);
        cancelTimer = setTimeout(() => {
          socket.destroy();
          finish({ err: cancelledError() });
        }, CANCEL_GRACE_MS);
        cancelTimer.unref();
      } else {
        socket.destroy();
        finish({ err: cancelledError() });
      }
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    socket.on('error', (cause) => {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') {
        finish({ err: unreachedDaemon(new ConfigurationError('NO_SESSION', 'no session daemon is running; run e2e session open first', { cause })) });
        return;
      }
      const failed = new InfrastructureError('SESSION_DAEMON_FAILED', `session daemon connection failed: ${cause.message}`, { cause });
      // Before the handshake answered, the request was never written, as when the daemon closed its end mid-hello.
      finish({ err: phase === 'hello' ? unreachedDaemon(failed) : failed });
    });

    socket.once('close', () => {
      if (!settled) {
        const closed = new InfrastructureError('SESSION_DAEMON_FAILED', 'session daemon closed the connection before answering');
        finish({ err: phase === 'hello' ? unreachedDaemon(closed) : closed });
      }
    });

    readSocketLines(socket, (line) => {
      if (line === '') return true;
      const reply = parseLine(line, DaemonReply);
      if (reply === undefined) {
        finish({ err: new InfrastructureError('SESSION_DAEMON_PROTOCOL', 'received an invalid reply from the session daemon') });
        return false;
      }

      if (reply.type === 'error') {
        const refused = new E2EError(reply.category, reply.code, reply.message);
        // Refused at the handshake because it is shutting down.
        finish({ err: phase === 'hello' && reply.code === 'SESSION_OPEN' ? unreachedDaemon(refused) : refused });
        return false;
      }

      if (phase === 'hello') {
        if (reply.type !== 'hello') {
          finish({ err: new InfrastructureError('SESSION_DAEMON_PROTOCOL', 'expected handshake reply from the session daemon') });
          return false;
        }
        clearTimeout(handshakeTimer);
        phase = 'request';
        socket.write(`${JSON.stringify(request)}\n`);
        return true;
      }

      if (reply.type === 'notice') {
        options.onNotice?.(reply.level, reply.message);
        return true;
      }

      if ('requestId' in reply && reply.requestId === requestId) {
        if (options.signal?.aborted === true) {
          finish({ err: cancelledError() });
          return false;
        }
        const matched = replySchema.safeParse(reply);
        if (!matched.success) {
          finish({ err: new InfrastructureError('SESSION_DAEMON_PROTOCOL', `unexpected "${reply.type}" reply for "${body.type}" request`) });
          return false;
        }
        finish({ ok: matched.data as DaemonReplyMap[K] });
        return false;
      }

      return true;
    });
  });
}

/** Listed session entry with its owning daemon's scope: the config file, or the working directory without one. */
export interface ListedSession extends SessionInfo {
  readonly scope: string;
}

/** A live daemon that could not be queried during `list --all` (e.g. protocol mismatch). */
export interface SkippedDaemon {
  readonly version: string;
  readonly scope: string;
  readonly reason: string;
}

/** Queries one live daemon for its open sessions. */
export async function listDaemonSessions(
  meta: DaemonMeta,
  version: string,
  signal?: AbortSignal,
): Promise<readonly ListedSession[]> {
  const reply = await sendDaemonRequest(meta, version, { type: 'list' }, { signal });
  return reply.sessions.map((session) => ({ ...session, scope: reply.scope }));
}

/** Queries every live daemon in the session directory (pruning dead ones) and returns all live sessions plus any skipped daemons. */
export async function listAllSessions(
  version: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ readonly sessions: readonly ListedSession[]; readonly skipped: readonly SkippedDaemon[] }> {
  const dir = ensureSessionDir(env);
  const entries = listDaemonMetas(dir);
  const sessions: ListedSession[] = [];
  const skipped: SkippedDaemon[] = [];
  for (const entry of entries) {
    if (signal?.aborted === true) throw cancelledError();
    if (!(await isSocketListening(entry.meta.socket))) {
      pruneStaleMeta(entry.path, entry.lock, entry.meta);
      continue;
    }
    try {
      sessions.push(...(await listDaemonSessions(entry.meta, version, signal)));
    } catch (cause) {
      if (signal?.aborted) throw cancelledError();
      skipped.push({
        version: entry.meta.version,
        scope: entry.meta.scope,
        reason: errorMessage(cause),
      });
    }
  }
  return { sessions, skipped };
}
