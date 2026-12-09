/**
 * The client half of the engine protocol: `connectEngine` turns an engine
 * server into an ordinary engine handle, so the harness drives a server in
 * another process, on another machine, or in another language exactly as it
 * drives an engine in its own process.
 *
 * A handle opens three kinds of connection, mirroring where the harness
 * calls an engine: a `run` connection per `prepare`, until its result is
 * disposed; a `worker` connection per `start`, until the worker is disposed,
 * which carries every handle the worker opens; and a `doctor` connection
 * per `doctor` call. None shares state with another, exactly as a runner and
 * its child-process workers share none.
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { InfrastructureError } from '../../internal/errors.ts';
import { obj } from '../../internal/objects.ts';
import { packageVersion } from '../../internal/package-version.ts';
import { isStrictlyInside } from '../../internal/paths.ts';
import { abortError, cancelledError, NEVER_ABORTS, withAbort, withinCleanupBudget } from '../../internal/time.ts';
import { EngineError, type EngineCall, type LocatorAction } from '../contract.ts';
import { defineEngine, type EngineSpec } from '../manifest.ts';
import { resolveExpression } from '../resolve.ts';
import type {
  EngineApp,
  EngineDisposable,
  EngineDisposeOptions,
  EngineDoctorCheck,
  EngineDoctorOptions,
  EngineEvent,
  EngineHandle,
  EngineOpenOptions,
  EnginePrepareOptions,
  EnginePrepareResult,
  EngineSnapshot,
  EngineStartOptions,
  EngineStorageData,
  EngineValidateOptions,
  EngineValidateResult,
  EngineAppDeclaration,
  EngineWorker,
  LocatorExpression,
  SemanticNode,
  VideoSegment,
} from '../index.ts';
import type { JsonValue } from '../../types.ts';
import { Connection, RpcError, RPC_ERRORS } from './connection.ts';
import { checkManifest, manifestMismatch } from './manifest.ts';
import {
  ENGINE_PROTOCOL_VERSION,
  LIFECYCLE_METHODS,
  METHODS,
  NOTIFICATIONS,
  decodeScreenshot,
  decodeError,
  decodeEvent,
  decodeSnapshot,
  decodeStorage,
  encodeAbortReason,
  encodeApp,
  encodeError,
  encodeLocatorAction,
  encodeStorage,
  type ConnectionRole,
  type EngineManifest,
  type EngineMethod,
  type InitializeParams,
  type InitializeResult,
  type OperationMethod,
  type WireDispose,
  type WireEvent,
  type WireSignal,
  type WireSnapshot,
} from './protocol.ts';
import type { EngineTransport, TransportConnection } from './transport.ts';

/** Options of `connectEngine`. */
export interface ConnectEngineOptions {
  /**
   * What the server is: its name, version, platform, and the methods it
   * answers. The harness reads it at config load; the server's own manifest
   * from `initialize` must match it.
   */
  readonly manifest: EngineManifest;
  /** How to reach the server: `spawnTransport` or `socketTransport`; `loopbackTransport` serves an in-process engine for tests. */
  readonly transport: EngineTransport;
  /** Engine options the server receives in `initialize`, as JSON. */
  readonly initializationOptions?: JsonValue;
  /** Checks the target's app at config load, on the client; see `Engine.validate`. */
  readonly validate?: (app: EngineAppDeclaration, options: EngineValidateOptions) => EngineValidateResult | void;
  /**
   * Answers locators on the client for a server without `engine/locate`:
   * each `locate` observes and resolves the expression over the tree with
   * the reference semantics (`resolveExpression`), so a server only has to
   * produce a tree.
   */
  readonly resolveLocators?: boolean;
}

/**
 * A handle opened on an engine server: the opaque id the server knows it
 * by, and its teardown. Operations on it go over its worker's connection.
 */
export interface RemoteHandle extends EngineDisposable {
  readonly id: string;
}

/** Budget of the `shutdown` handshake when a connection closes. */
const DEFAULT_CLOSE_MS = 5000;

/** How long a server's `doctor` may take to stop once its signal aborted, before its connection closes. */
const DOCTOR_ABORT_GRACE_MS = 5000;

/** The runner version `initialize` reports; servers check the protocol version, never this. */
const CLIENT_VERSION = packageVersion(import.meta.url, '../../../package.json', '0.0.0');

/** What opening a connection needs from the hook that opens it. */
interface OpenContext {
  readonly role: ConnectionRole;
  readonly cwd: string;
  readonly app: EngineApp;
  readonly signal: AbortSignal;
  /** Where the server's `engine/notice` lines go: the opening hook's `onNotice`. */
  readonly onNotice: (line: string) => void;
}

/** One open connection and the state that lives exactly as long as it. */
interface Link {
  readonly connection: Connection;
  readonly transport: TransportConnection;
  readonly signals: SignalEncoder;
  readonly onNotice: (line: string) => void;
}

/** A started worker on the client: its connection, its staging directory, and the handles open on it. */
interface WorkerState {
  readonly link: Link;
  readonly id: string;
  /** The staging directory's real path, which every file the server reports must be strictly inside. */
  readonly stagingDir: string;
  readonly handles: Map<string, HandleState>;
  nextHandle: number;
  disposed: boolean;
}

/** An open handle on the client: where its notifications go, delivered one at a time in order. */
interface HandleState {
  readonly worker: WorkerState;
  readonly onEvent: ((event: EngineEvent) => void) | undefined;
  readonly onError: ((error: unknown) => void) | undefined;
  queue: Promise<void>;
  /** Set once its dispose starts: no operation is sent, but what the server reports until it answers is still delivered. */
  closing: boolean;
  disposed: boolean;
}

/**
 * Connects to an engine server and returns it as an engine handle, the
 * value a target's `engine` takes. The handle is built from the manifest
 * and checked by `defineEngine`, so a manifest is held to every rule an
 * engine in this process is.
 */
export function connectEngine(options: ConnectEngineOptions): EngineHandle<RemoteHandle, JsonValue> {
  return defineEngine(new EngineClient(checkManifest(options.manifest), options).spec());
}

/** The engine half of `connectEngine`: one server's connections, and the engine members that drive them. */
class EngineClient {
  readonly #manifest: EngineManifest;
  readonly #options: ConnectEngineOptions;
  readonly #handles = new WeakMap<RemoteHandle, HandleState>();

  constructor(manifest: EngineManifest, options: ConnectEngineOptions) {
    this.#manifest = manifest;
    this.#options = options;
  }

  /** The engine the manifest describes, each declared method one member; `defineEngine` checks it. */
  spec(): EngineSpec<RemoteHandle, JsonValue, string, {}> {
    const manifest = this.#manifest;
    const has = (method: EngineMethod): boolean => manifest.methods.includes(method);
    const members: Record<string, unknown> = {};
    for (const method of manifest.methods) {
      const spec = METHODS[method];
      if (spec.kind === 'operation') {
        setMember(members, spec.member, (handle: RemoteHandle, ...args: unknown[]) => this.#operate(method, spec, handle, args));
      }
    }
    if (members['locate'] === undefined && this.#options.resolveLocators === true && members['observe'] !== undefined) {
      const observe = members['observe'] as (handle: RemoteHandle, options: object, call: EngineCall) => Promise<EngineSnapshot>;
      members['locate'] = async (handle: RemoteHandle, expression: LocatorExpression, call: EngineCall): Promise<readonly SemanticNode[]> =>
        resolveExpression(expression, (await observe(handle, {}, call)).root.children ?? []);
    }
    return {
      ...obj({
        name: manifest.name,
        version: manifest.version,
        spiVersion: manifest.spiVersion,
        platform: manifest.platform,
        actions: manifest.actions,
        pointerActions: manifest.pointerActions,
        validate: this.#options.validate,
        prepare: has('lifecycle/prepare') ? (options: EnginePrepareOptions) => this.#prepare(options) : undefined,
        doctor: has('lifecycle/doctor') ? (options: EngineDoctorOptions) => this.#doctor(options) : undefined,
      }),
      ...(members as Partial<EngineSpec<RemoteHandle, JsonValue, string, {}>>),
      start: (options: EngineStartOptions<JsonValue>) => this.#start(options),
    };
  }

  /** Sends one operation over the handle's worker connection: the handle, its arguments by name, the call last; its result decoded. */
  async #operate(method: EngineMethod, spec: OperationMethod, handle: RemoteHandle, args: readonly unknown[]): Promise<unknown> {
    const state = this.#handles.get(handle);
    if (state === undefined || state.disposed || state.closing) {
      throw new EngineError('INVALID_STATE', `engine "${this.#manifest.name}" has no open handle ${JSON.stringify(handle?.id)}`, { retryable: false });
    }
    const { link } = state.worker;
    const call = args[spec.args.length] as EngineCall;
    const scoped = link.signals.scoped(call.signal);
    const params: Record<string, unknown> = { handle: handle.id };
    spec.args.forEach((name, index) => {
      if (name === 'action' && spec.member === 'perform') params[name] = encodeLocatorAction(args[index] as LocatorAction);
      else if (name === 'storage') params[name] = encodeStorage(args[index] as EngineStorageData);
      else params[name] = args[index];
    });
    params['call'] = obj({ signal: scoped.wire, timeoutMs: call.timeoutMs, origin: call.origin, screenId: call.screenId });
    let result: unknown;
    try {
      result = await this.#call(link, method, params);
    } finally {
      scoped.release();
      // The server sent every event and failure before its answer, a failed flush's included; the runner reads the verdict once they are delivered.
      if (spec.member === 'flush') await drained(state);
    }
    switch (spec.result) {
      case 'snapshot':
        return decodeSnapshot(result as WireSnapshot);
      case 'png':
        return decodeScreenshot(result);
      case 'storage':
        return decodeStorage(result);
      case 'video':
        return decodeVideos(state.worker.stagingDir, result);
      default:
        return result ?? undefined;
    }
  }

  /** Opens the `run` connection and prepares on it; disposing the result ends the connection. */
  async #prepare(options: EnginePrepareOptions): Promise<EnginePrepareResult<JsonValue>> {
    const { signal, onNotice, app, ...rest } = options;
    const link = await this.#open({ role: 'run', cwd: options.projectRoot, app, signal, onNotice });
    let answer: { readonly prepared: string; readonly workers?: readonly JsonValue[] };
    try {
      answer = (await this.#call(link, 'lifecycle/prepare', { ...rest, app: encodeApp(app), signal: link.signals.encode(signal) })) as typeof answer;
    } catch (cause) {
      await this.#close(link, DEFAULT_CLOSE_MS);
      throw cause;
    }
    let disposed = false;
    return obj({
      workers: answer.workers,
      dispose: async (dispose: EngineDisposeOptions) => {
        if (disposed) return;
        disposed = true;
        try {
          await this.#bounded(link, LIFECYCLE_METHODS.prepareDispose, { prepared: answer.prepared, ...this.#wireDispose(link, dispose) }, dispose.signal);
        } finally {
          await this.#close(link, DEFAULT_CLOSE_MS);
        }
      },
    });
  }

  /**
   * Opens a `doctor` connection for the hook alone and closes it after:
   * `e2e doctor` starts no run. At the signal the server is told to stop and
   * gets `DOCTOR_ABORT_GRACE_MS` to answer before the connection closes.
   */
  async #doctor(options: EngineDoctorOptions): Promise<readonly EngineDoctorCheck[]> {
    const { signal, onNotice, app, ...rest } = options;
    if (signal.aborted) throw abortError(signal, cancelledError);
    const link = await this.#open({ role: 'doctor', cwd: options.projectRoot, app, signal, onNotice });
    const call = this.#call(link, 'lifecycle/doctor', { ...rest, app: encodeApp(app), signal: link.signals.encode(signal) });
    try {
      return (await withAbort(call, signal, cancelledError)) as readonly EngineDoctorCheck[];
    } catch (cause) {
      if (signal.aborted) await withinCleanupBudget(call, { signal: NEVER_ABORTS, timeoutMs: DOCTOR_ABORT_GRACE_MS });
      throw cause;
    } finally {
      await this.#close(link, DEFAULT_CLOSE_MS);
    }
  }

  /**
   * Starts a worker on a `worker` connection of its own, with a fresh
   * staging directory the server writes videos and downloads into. The
   * directory is removed when the worker is disposed, or when the start fails.
   */
  async #start(options: EngineStartOptions<JsonValue>): Promise<EngineWorker<RemoteHandle>> {
    const { signal, onNotice, app, ...rest } = options;
    const stagingDir = await realpath(await mkdtemp(path.join(tmpdir(), 'e2e-engine-')));
    let link: Link | undefined;
    let state: WorkerState | undefined;
    try {
      const handles = new Map<string, HandleState>();
      link = await this.#open({ role: 'worker', cwd: options.projectRoot, app, signal, onNotice }, handles);
      // Bounded by its own signal: a server that never answers must not hold the connection and the staging directory.
      const starting = this.#call(link, LIFECYCLE_METHODS.start, { ...rest, app: encodeApp(app), signal: link.signals.encode(signal), stagingDir });
      const answer = (await withAbort(starting, signal, cancelledError)) as { readonly worker: string };
      state = { link, id: answer.worker, stagingDir, handles, nextHandle: 1, disposed: false };
    } catch (cause) {
      if (link !== undefined) await this.#close(link, DEFAULT_CLOSE_MS);
      await rm(stagingDir, { recursive: true, force: true });
      throw cause;
    }
    const worker = state;
    return {
      open: (open) => this.#openHandle(worker, open),
      dispose: (dispose) => this.#disposeWorker(worker, dispose),
    };
  }

  /**
   * Opens a handle under an id the client mints, registered before the
   * request goes out: the server may report events while it opens.
   */
  async #openHandle(worker: WorkerState, options: EngineOpenOptions): Promise<RemoteHandle> {
    if (worker.disposed) throw new EngineError('INVALID_STATE', `engine "${this.#manifest.name}" worker is disposed`, { retryable: false });
    const id = `h${String(worker.nextHandle)}`;
    worker.nextHandle += 1;
    const state: HandleState = { worker, onEvent: options.onEvent, onError: options.onError, queue: Promise.resolve(), closing: false, disposed: false };
    worker.handles.set(id, state);
    const opening = this.#call(worker.link, LIFECYCLE_METHODS.open, obj({
      worker: worker.id,
      handle: id,
      basicAuth: options.basicAuth,
      traced: options.traced === true ? true : undefined,
      signal: worker.link.signals.encode(options.signal),
    }));
    try {
      // Bounded by its own signal: a server that ignores the abort must not hold the attempt.
      await withAbort(opening, options.signal, cancelledError);
    } catch (cause) {
      state.disposed = true;
      worker.handles.delete(id);
      // A server that still finishes the open has a handle no one will dispose: dispose it when it answers.
      void opening.then(
        () => (worker.disposed ? undefined : this.#bounded(worker.link, LIFECYCLE_METHODS.handleDispose, { handle: id, ...this.#wireDispose(worker.link, { signal: AbortSignal.timeout(DEFAULT_CLOSE_MS) }) }, AbortSignal.timeout(DEFAULT_CLOSE_MS))),
        () => undefined,
      ).catch(() => undefined);
      throw cause;
    }
    const handle: RemoteHandle = {
      id,
      dispose: async (dispose) => {
        if (state.closing || state.disposed) return;
        state.closing = true;
        try {
          if (worker.disposed) return;
          await this.#bounded(worker.link, LIFECYCLE_METHODS.handleDispose, { handle: id, ...this.#wireDispose(worker.link, dispose) }, dispose.signal);
          // The server sent every download the handle reported before its answer: an engine without `flush` has no other drain.
          await withinCleanupBudget(drained(state), { signal: dispose.signal, timeoutMs: dispose.timeoutMs ?? DEFAULT_CLOSE_MS });
        } finally {
          state.disposed = true;
          worker.handles.delete(id);
        }
      },
    };
    this.#handles.set(handle, state);
    return handle;
  }

  /** Disposes a worker on the server, ends its connection, and removes its staging directory. */
  async #disposeWorker(worker: WorkerState, options: EngineDisposeOptions): Promise<void> {
    if (worker.disposed) return;
    worker.disposed = true;
    for (const handle of worker.handles.values()) handle.disposed = true;
    worker.handles.clear();
    try {
      await this.#bounded(worker.link, LIFECYCLE_METHODS.workerDispose, { worker: worker.id, ...this.#wireDispose(worker.link, options) }, options.signal);
    } finally {
      await this.#close(worker.link, DEFAULT_CLOSE_MS);
      await rm(worker.stagingDir, { recursive: true, force: true });
    }
  }

  #wireDispose(link: Link, options: EngineDisposeOptions): WireDispose {
    return obj({ signal: link.signals.encode(options.signal), timeoutMs: options.timeoutMs, reuseSignal: options.reuseSignal === undefined ? undefined : link.signals.encode(options.reuseSignal) });
  }

  /**
   * Sends a teardown bounded by its own signal: a server that ignores it
   * must not keep the connection, or its process, open past it.
   */
  async #bounded(link: Link, method: string, params: object, signal: AbortSignal): Promise<void> {
    const timedOut = (): Error =>
      new EngineError('OPERATION_TIMEOUT', `engine server ${this.#options.transport.label} did not answer ${method} before its signal aborted`, { retryable: false });
    await withAbort(this.#call(link, method, params), signal, timedOut);
  }

  /**
   * Opens a connection: the transport, then `initialize`, whose manifest
   * must match the declared one. `handles` routes a worker connection's
   * handle notifications; other connections carry none.
   */
  async #open(context: OpenContext, handles?: ReadonlyMap<string, HandleState>): Promise<Link> {
    const { transport } = this.#options;
    // The transport's signal covers opening only: the hook's own signal can
    // abort long after (a worker's start signal aborts with the worker).
    const opening = new AbortController();
    const forward = (): void => opening.abort(context.signal.reason);
    if (context.signal.aborted) forward();
    else context.signal.addEventListener('abort', forward, { once: true });
    let streams: TransportConnection;
    try {
      streams = await transport.open({ role: context.role, cwd: context.cwd, app: context.app, signal: opening.signal });
    } finally {
      context.signal.removeEventListener('abort', forward);
    }
    const signals = new SignalEncoder();
    const connection = this.#connection(streams, context.onNotice, handles, () => signals.dispose());
    signals.attach(connection);
    const link: Link = { connection, transport: streams, signals, onNotice: context.onNotice };
    try {
      const params: InitializeParams = obj({
        protocolVersion: ENGINE_PROTOCOL_VERSION,
        clientInfo: { name: 'e2e', version: CLIENT_VERSION },
        role: context.role,
        initializationOptions: this.#options.initializationOptions,
      });
      const result = (await withAbort(this.#call(link, 'initialize', params), context.signal, cancelledError)) as InitializeResult;
      if (result?.protocolVersion !== ENGINE_PROTOCOL_VERSION) {
        throw new InfrastructureError(
          'ENGINE_FAILURE',
          `engine server ${transport.label} speaks protocol ${String(result?.protocolVersion)}; this runner speaks ${String(ENGINE_PROTOCOL_VERSION)}`,
        );
      }
      const mismatch = manifestMismatch(this.#manifest, result.manifest);
      if (mismatch !== undefined) {
        throw new InfrastructureError(
          'ENGINE_FAILURE',
          `engine server ${transport.label} announced a manifest that differs from the one declared for "${this.#manifest.name}": ${mismatch}`,
        );
      }
      connection.notify('initialized', {});
      return link;
    } catch (cause) {
      connection.close('initialize failed');
      await streams.close(0);
      throw cause;
    }
  }

  /** A connection over `streams` that sends notices to `onNotice` and each handle's events and failures to that handle. */
  #connection(streams: TransportConnection, onNotice: (line: string) => void, handles: ReadonlyMap<string, HandleState> | undefined, onClose: () => void): Connection {
    const label = this.#options.transport.label;
    // A handle disposed, or one this connection never opened, gets nothing.
    const live = (id: unknown): HandleState | undefined => {
      const state = typeof id === 'string' ? handles?.get(id) : undefined;
      return state === undefined || state.disposed ? undefined : state;
    };
    // In order, and never into a handle disposed while an earlier one was being checked.
    const deliver = (state: HandleState, work: () => Promise<void> | void): void => {
      state.queue = state.queue.then(async () => {
        if (!state.disposed) await work();
      }).catch((cause: unknown) => onNotice(`engine server ${label}: a handle callback failed: ${cause instanceof Error ? cause.message : String(cause)}`));
    };
    return new Connection(streams, {
      encodeError,
      onClose,
      onNotificationError: (method, cause) =>
        onNotice(`engine server ${label} sent a malformed "${method}" notification: ${cause instanceof Error ? cause.message : String(cause)}`),
      notifications: {
        [NOTIFICATIONS.notice]: (params) => onNotice(String((params as { line: unknown }).line)),
        [NOTIFICATIONS.event]: (params) => {
          const { handle, event } = params as { handle: unknown; event: WireEvent };
          const state = live(handle);
          if (state?.onEvent === undefined) return;
          const decoded = decodeEvent(event);
          const onEvent = state.onEvent;
          deliver(state, async () => {
            if (decoded.type !== 'download') return onEvent(decoded);
            const staged = await stagedFile(state.worker.stagingDir, decoded.path);
            if (staged === undefined) {
              onNotice(`engine server ${label} reported a download outside the worker's staging directory, dropped: ${JSON.stringify(decoded.path)}`);
              return;
            }
            if (!state.disposed) onEvent({ ...decoded, path: staged });
          });
        },
        [NOTIFICATIONS.error]: (params) => {
          const { handle, error } = params as { handle: unknown; error: Parameters<typeof decodeError>[0] };
          const state = live(handle);
          if (state?.onError === undefined) return;
          const onError = state.onError;
          const decoded = decodeError(error);
          deliver(state, () => onError(decoded));
        },
      },
    });
  }

  /** Ends a connection: `shutdown`, `exit`, then the transport, all within `timeoutMs`. */
  async #close(link: Link, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    try {
      if (link.connection.closed === undefined) {
        await withAbort(link.connection.request('shutdown'), AbortSignal.timeout(Math.max(0, timeoutMs)), cancelledError);
        link.connection.notify('exit');
      }
    } catch {
      // A server that cannot shut down cleanly is stopped by its transport.
    } finally {
      link.connection.close('the client closed the connection');
      await link.transport.close(Math.max(0, deadline - Date.now()));
    }
  }

  /** Sends one request and rethrows its failure as the error the engine member threw. */
  async #call(link: Link, method: string, params: object): Promise<unknown> {
    try {
      return await link.connection.request(method, params);
    } catch (cause) {
      if (!(cause instanceof RpcError)) throw cause;
      if (cause.code === RPC_ERRORS.connectionClosed) {
        const diagnostics = link.transport.diagnostics?.() ?? '';
        throw new InfrastructureError(
          'ENGINE_FAILURE',
          `engine server ${this.#options.transport.label} closed the connection: ${cause.message}${diagnostics === '' ? '' : `; ${diagnostics}`}`,
        );
      }
      throw decodeError(cause);
    }
  }
}

/** Resolves once every event and failure queued for a handle so far, and any queued while waiting, has been delivered. */
async function drained(state: HandleState): Promise<void> {
  for (let queue = state.queue; ; queue = state.queue) {
    await queue;
    if (queue === state.queue) return;
  }
}

/** Sets a `member` path of `METHODS` on an engine being built: a top-level member, or a member of a group. */
function setMember(engine: Record<string, unknown>, member: string, value: unknown): void {
  const [group, hook] = member.split('.') as [string, string | undefined];
  if (hook === undefined) {
    engine[group] = value;
    return;
  }
  const nested = (engine[group] ??= {}) as Record<string, unknown>;
  nested[hook] = value;
}

/**
 * The real path of a file the server reported, when it is strictly inside
 * the worker's staging directory (itself a real path); undefined for any
 * other path, a missing file included. The harness moves and deletes what it
 * gets, so a server may hand over only what it wrote there.
 */
async function stagedFile(stagingDir: string, file: unknown): Promise<string | undefined> {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) return undefined;
  try {
    const real = await realpath(file);
    return isStrictlyInside(stagingDir, real) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The segments `artifacts/stopVideo` answered, held to `VideoSegment`: a
 * file strictly inside the worker's staging directory, since the harness
 * moves and reads it, or a link, whose URL is checked where it is
 * registered. Anything else fails the stop. Each `startedAt` is rewritten
 * as a UTC ISO timestamp.
 */
async function decodeVideos(stagingDir: string, result: unknown): Promise<readonly VideoSegment[]> {
  if (!Array.isArray(result)) throw malformedVideos();
  return Promise.all(
    result.map(async (segment: unknown): Promise<VideoSegment> => {
      if (typeof segment !== 'object' || segment === null) throw malformedVideos();
      const { path: file, url, mediaType, startedAt: started } = segment as Record<string, unknown>;
      if (typeof started !== 'string' || Number.isNaN(Date.parse(started))) throw malformedVideos();
      // The report takes one spelling of a time; a server in another language may send an offset.
      const startedAt = new Date(started).toISOString();
      if (file !== undefined) {
        const staged = await stagedFile(stagingDir, file);
        if (staged === undefined) {
          throw new EngineError('ENGINE_FAILURE', `engine server reported a video outside the worker's staging directory: ${JSON.stringify(file)}`, { retryable: false });
        }
        return { path: staged, startedAt };
      }
      if (typeof url === 'string' && typeof mediaType === 'string' && mediaType.trim() !== '') return { url, mediaType, startedAt };
      throw malformedVideos();
    }),
  );
}

function malformedVideos(): EngineError {
  return new EngineError('ENGINE_FAILURE', 'engine server answered artifacts/stopVideo with something other than a list of video files and links', { retryable: false });
}

/**
 * Mints ids for the `AbortSignal`s a connection carries and sends `$/abort`
 * when one aborts. A lifecycle signal keeps one id for the connection's
 * life; an operation's call signal gets a fresh id per call, released once
 * the call settles, as the server forgets it then. Disposed when the
 * connection closes, which detaches it from every signal it listened to.
 */
class SignalEncoder {
  readonly #ids = new WeakMap<AbortSignal, number>();
  readonly #disposed = new AbortController();
  #connection: Connection | undefined;
  #next = 1;

  /** Sends this encoder's `$/abort` notifications over `connection`. */
  attach(connection: Connection): void {
    this.#connection = connection;
  }

  /** Removes every abort listener this encoder added. */
  dispose(): void {
    this.#disposed.abort();
  }

  /** The wire form of a lifecycle signal: one id per signal, for the connection's life. */
  encode(signal: AbortSignal): WireSignal {
    let id = this.#ids.get(signal);
    if (id === undefined) {
      id = this.#mint();
      this.#ids.set(signal, id);
      this.#listen(signal, id, this.#disposed.signal);
    }
    return this.#wire(signal, id);
  }

  /** The wire form of one call's signal, under a fresh id whose listener `release` removes. */
  scoped(signal: AbortSignal): { readonly wire: WireSignal; release(): void } {
    const id = this.#mint();
    const scope = new AbortController();
    this.#listen(signal, id, AbortSignal.any([this.#disposed.signal, scope.signal]));
    return { wire: this.#wire(signal, id), release: () => scope.abort() };
  }

  #mint(): number {
    const id = this.#next;
    this.#next += 1;
    return id;
  }

  #listen(signal: AbortSignal, id: number, until: AbortSignal): void {
    if (signal.aborted) return;
    signal.addEventListener('abort', () => this.#connection?.notify('$/abort', obj({ id, reason: encodeAbortReason(signal.reason) })), { once: true, signal: until });
  }

  #wire(signal: AbortSignal, id: number): WireSignal {
    if (!signal.aborted) return { id };
    return obj({ id, aborted: true as const, reason: encodeAbortReason(signal.reason) });
  }
}
