/**
 * The server half of the engine protocol: `serveEngine` answers the protocol
 * with an engine built by `defineEngine`, so any engine written in
 * TypeScript can run in a process of its own. An engine in another language
 * implements the same messages; this file is their reference implementation.
 */

import { randomBytes } from 'node:crypto';
import { copyFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { errorMessage } from '../../internal/errors.ts';
import { validateJsonEntries } from '../../internal/json-value.ts';
import { obj } from '../../internal/objects.ts';
import { isStrictlyInside } from '../../internal/paths.ts';
import { withinCleanupBudget } from '../../internal/time.ts';
import { ENGINE_SPI_VERSION, EngineError, type EngineCall } from '../contract.ts';
import { isEngineHandle } from '../manifest.ts';
import type {
  EngineDisposable,
  EngineDisposeOptions,
  EngineEvent,
  EngineHandle,
  EnginePrepareResult,
  EngineSnapshot,
  EngineStorageData,
  EngineWorker,
  VideoSegment,
} from '../index.ts';
import { Connection, RPC_ERRORS, RpcError, type MessageStreams } from './connection.ts';
import { describeEngine } from './manifest.ts';
import {
  ENGINE_METHODS,
  ENGINE_PROTOCOL_VERSION,
  LIFECYCLE_METHODS,
  METHODS,
  NOTIFICATIONS,
  decodeError,
  decodeLocatorAction,
  decodeStorage,
  encodeScreenshot,
  encodeError,
  encodeEvent,
  encodeSnapshot,
  encodeStorage,
  engineMember,
  type AbortParams,
  type InitializeParams,
  type InitializeResult,
  type OperationMethod,
  type WireCall,
  type WireDispose,
  type WireDoctorParams,
  type WireLocatorAction,
  type WireOpenParams,
  type WirePrepareParams,
  type WireSignal,
  type WireStartParams,
} from './protocol.ts';

/** Builds the engine to serve from the options the client passed to `initialize`. */
type EngineFactory = (initializationOptions: unknown) => EngineHandle | Promise<EngineHandle>;

/**
 * Serves one engine over one connection until the client sends `exit` or
 * the streams close. `engine` is the engine itself, or a factory that builds
 * it from the client's `initializationOptions`. Resolves once the connection
 * is closed; a server process then exits.
 *
 * Defaults to the process's stdin and stdout, the transport a client's
 * `spawnTransport` opens: keep the engine's own logging on stderr.
 */
export function serveEngine(
  engine: EngineHandle | EngineFactory,
  streams: MessageStreams = { input: process.stdin, output: process.stdout },
): Promise<void> {
  return new EngineServer(engine, streams).closed;
}

/** A worker the server started, and the staging directory its files go into. */
interface ServedWorker {
  readonly worker: EngineWorker<EngineDisposable>;
  readonly stagingDir: string;
}

/** A handle the server opened, and the worker it is open on. */
interface ServedHandle {
  readonly handle: EngineDisposable;
  readonly workerId: string;
}

/** A local signal for one wire signal id, kept while a request that carries it runs. */
interface ServedSignal {
  readonly controller: AbortController;
  /** Requests still running with it; the signal is forgotten when the last settles. */
  users: number;
  /** Of those, the disposes: a disconnect leaves their signal to the cleanup deadline rather than aborting it. */
  disposes: number;
  /** Of those, the disposes it is the reuse permission of: a disconnect revokes it at once, since no client is left to reuse anything. */
  reuses: number;
}

/** What a request holds a signal as: its own signal, a dispose's cleanup signal, or a dispose's reuse permission. */
type SignalUse = 'request' | 'dispose' | 'reuse';

/**
 * How long a server cleans up after a client that vanished: every handle,
 * then every worker, then every prepared run, each disposed under a signal
 * that aborts at this deadline. A `prepare`, `start`, or `open` that finishes
 * after the client vanished disposes what it made under a deadline this long
 * of its own.
 */
const DISCONNECT_CLEANUP_MS = 30_000;

class EngineServer {
  readonly #source: EngineHandle | EngineFactory;
  readonly #connection: Connection;
  readonly #signals = new Map<number, ServedSignal>();
  readonly #prepared = new Map<string, EnginePrepareResult<unknown>>();
  readonly #workers = new Map<string, ServedWorker>();
  readonly #handles = new Map<string, ServedHandle>();
  /** Handles whose events still go to the client: from the start of `worker/open` until `handle/dispose`. */
  readonly #live = new Set<string>();
  /** Downloads each handle is still moving into its worker's staging directory, which `flush` waits for. */
  readonly #staging = new Map<string, Set<Promise<void>>>();
  /** `prepare`, `start`, and `open` requests still running, which a disconnect cleanup waits for. */
  readonly #opening = new Set<Promise<unknown>>();
  /** The client's disposes still running, which a disconnect cleanup waits for until its deadline. */
  readonly #disposals = new Set<Promise<unknown>>();
  /** Disposes of what finished opening after the client vanished, each bounded by a deadline of its own, which a disconnect cleanup waits for. */
  readonly #lateDisposals = new Set<Promise<unknown>>();
  /** Set once the client vanished: what an `open`, `start`, or `prepare` returns after it is disposed at once. */
  #abandoned = false;
  #nextId = 1;
  #engine: EngineHandle | undefined;
  #shutdown = false;
  /** Settles once the connection is closed. */
  readonly closed: Promise<void>;

  constructor(source: EngineHandle | EngineFactory, streams: MessageStreams) {
    let onClose: () => void = () => {};
    this.closed = new Promise<void>((resolve) => {
      onClose = resolve;
    });
    this.#source = source;
    this.#connection = new Connection(streams, {
      encodeError,
      onClose: () => {
        this.#live.clear();
        // One that shut down cleanly disposed what it started, and its signals stay as it left them.
        if (this.#shutdown) {
          this.#signals.clear();
          onClose();
          return;
        }
        // A client that vanished can neither abort nor dispose what it started: the server does both.
        this.#abandoned = true;
        const deadline = AbortSignal.timeout(DISCONNECT_CLEANUP_MS);
        for (const { controller, disposes, reuses } of this.#signals.values()) {
          // A dispose already running keeps its signal until the deadline: aborting it would cut short the cleanup it is.
          if (disposes > 0 && reuses === 0) deadline.addEventListener('abort', () => controller.abort(deadline.reason), { once: true });
          else controller.abort();
        }
        this.#signals.clear();
        void this.#cleanUp(deadline).finally(onClose);
      },
      requests: {
        initialize: (params) => this.#initialize(params as InitializeParams),
        shutdown: async () => {
          this.#shutdown = true;
          return null;
        },
      },
      notifications: {
        initialized: () => {},
        exit: () => this.#connection.close('the client sent exit'),
        '$/abort': (params) => {
          const { id, reason } = params as AbortParams;
          this.#signals.get(id)?.controller.abort(reason === undefined ? undefined : decodeError(reason));
          this.#signals.delete(id);
        },
      },
    });
  }

  async #initialize(params: InitializeParams): Promise<InitializeResult> {
    if (params.protocolVersion !== ENGINE_PROTOCOL_VERSION) {
      throw new RpcError({
        code: RPC_ERRORS.invalidRequest,
        message: `this engine server speaks protocol ${ENGINE_PROTOCOL_VERSION}; the client asked for ${String(params.protocolVersion)}`,
      });
    }
    if (this.#engine === undefined) {
      const engine = isEngineHandle(this.#source) ? this.#source : await this.#source(params.initializationOptions);
      if (!isEngineHandle(engine)) throw new Error('the engine factory must return a defineEngine() handle');
      if (engine.spiVersion !== ENGINE_SPI_VERSION) throw new Error(`engine "${engine.name}" declares an unsupported spiVersion`);
      this.#engine = engine;
      this.#register(engine);
    }
    return { protocolVersion: ENGINE_PROTOCOL_VERSION, manifest: describeEngine(this.#engine) };
  }

  /** Registers the lifecycle every engine has, and one request handler per optional method `engine` answers. */
  #register(engine: EngineHandle): void {
    // The connection hands over parsed JSON; each handler names the shape its method carries.
    const on = <Params,>(method: string, handler: (params: Params) => Promise<unknown>): void =>
      this.#connection.onRequest(method, (params) => handler((params ?? {}) as Params));
    const onNotice = (line: string): void => this.#connection.notify(NOTIFICATIONS.notice, { line });
    for (const method of ENGINE_METHODS) {
      const spec = METHODS[method];
      const member = engineMember(engine, spec.member);
      if (member === undefined) continue;
      if (spec.kind === 'operation') {
        on<Readonly<Record<string, unknown>>>(method, (params) => this.#operate(spec, member, params));
        continue;
      }
      if (spec.member === 'prepare') {
        on<WirePrepareParams>(method, (wire) => this.#opened(wire.signal, async (signal) => {
          const result = ((await member({ ...wire, signal, onNotice })) ?? {}) as EnginePrepareResult<unknown>;
          const dispose = result.dispose === undefined ? undefined : (options: EngineDisposeOptions) => result.dispose!(options);
          this.#refuseIfAbandoned(dispose);
          await this.#refuseInvalidWorkers(result.workers, dispose);
          const id = this.#mint('p');
          this.#prepared.set(id, result);
          return obj({ prepared: id, workers: result.workers });
        }));
        on<WireDispose & { readonly prepared: string }>(LIFECYCLE_METHODS.prepareDispose, (params) => this.#disposing(params, async (options) => {
          const id = String(params.prepared);
          const prepared = this.#prepared.get(id);
          this.#prepared.delete(id);
          await prepared?.dispose?.(options);
          return null;
        }));
        continue;
      }
      on<WireDoctorParams>(method, (wire) => this.#using(wire.signal, (signal) => member({ ...wire, signal, onNotice })));
    }
    on<WireStartParams>(LIFECYCLE_METHODS.start, ({ stagingDir, signal: wire, ...rest }) => this.#opened(wire, async (signal) => {
      const worker = await engine.start({ ...rest, signal, onNotice });
      this.#refuseIfAbandoned((options) => worker.dispose(options));
      const id = this.#mint('w');
      this.#workers.set(id, { worker, stagingDir });
      return { worker: id };
    }));
    on<WireOpenParams>(LIFECYCLE_METHODS.open, (params) => this.#opened(params.signal, (signal) => this.#open(params, signal)));
    on<WireDispose & { readonly worker: string }>(LIFECYCLE_METHODS.workerDispose, (params) => this.#disposing(params, async (options) => {
      const id = String(params.worker);
      const served = this.#workers.get(id);
      this.#workers.delete(id);
      // A handle the client left open goes first, as it would have gone before its worker: what it holds is released, not dropped.
      const owned = [...this.#handles].filter(([, handle]) => handle.workerId === id);
      for (const [handleId] of owned) {
        this.#handles.delete(handleId);
        this.#forget(handleId);
      }
      const startedMs = Date.now();
      const { reuseSignal: _reuse, ...handleOptions } = options;
      await Promise.allSettled(owned.map(([, { handle }]) => attempt(() => handle.dispose(handleOptions))));
      const remaining = options.timeoutMs === undefined ? {} : { timeoutMs: Math.max(0, options.timeoutMs - (Date.now() - startedMs)) };
      await served?.worker.dispose({ ...options, ...remaining });
      return null;
    }));
    on<WireDispose & { readonly handle: string }>(LIFECYCLE_METHODS.handleDispose, (params) => this.#disposing(params, async (options) => {
      const id = String(params.handle);
      const served = this.#handles.get(id);
      this.#handles.delete(id);
      // Downloads the last operation reported reach the client before the answer: an engine without `flush` has no other drain.
      const startedMs = Date.now();
      await withinCleanupBudget(this.#drainStaging(id), { signal: options.signal, timeoutMs: options.timeoutMs ?? DISCONNECT_CLEANUP_MS });
      this.#forget(id);
      const remaining = options.timeoutMs === undefined ? {} : { timeoutMs: Math.max(0, options.timeoutMs - (Date.now() - startedMs)) };
      await served?.handle.dispose({ ...options, ...remaining });
      return null;
    }));
  }

  /**
   * Runs a dispose with its cleanup signal and, when given, its reuse
   * permission, each held while it runs, and tracked until it settles so a
   * disconnect cleanup waits for it.
   */
  #disposing(wire: WireDispose, work: (options: EngineDisposeOptions) => Promise<null>): Promise<null> {
    const running = this.#using(wire.signal, (signal) => {
      const reuse = wire.reuseSignal;
      const budget = typeof wire.timeoutMs === 'number' && Number.isFinite(wire.timeoutMs) && wire.timeoutMs >= 0 ? { timeoutMs: wire.timeoutMs } : {};
      return reuse === undefined ? work({ signal, ...budget }) : this.#using(reuse, (reuseSignal) => work({ signal, ...budget, reuseSignal }), 'reuse');
    }, 'dispose');
    track(this.#disposals, running);
    return running;
  }

  /**
   * Fails a `prepare` whose worker entries would not cross as JSON (a hole,
   * `undefined`, a non-finite number, a BigInt, anything not plain), before
   * any of it is serialized, and disposes what it provisioned: the client
   * never learns its id, so it could never dispose it.
   */
  async #refuseInvalidWorkers(workers: unknown, dispose: ((options: EngineDisposeOptions) => Promise<void>) | undefined): Promise<void> {
    if (workers === undefined) return;
    try {
      if (!Array.isArray(workers)) throw new Error('prepare() must return workers as an array');
      validateJsonEntries(workers, (index) => `prepare() worker entry ${index}`);
    } catch (cause) {
      const signal = AbortSignal.timeout(DISCONNECT_CLEANUP_MS);
      if (dispose !== undefined) await withinCleanupBudget(dispose({ signal }), { signal, timeoutMs: DISCONNECT_CLEANUP_MS });
      throw new EngineError('ENGINE_FAILURE', errorMessage(cause), { retryable: false });
    }
  }

  /** Stops a handle's events, and forgets its pending downloads. */
  #forget(id: string): void {
    this.#live.delete(id);
    this.#staging.delete(id);
  }

  /** Runs a `prepare`, `start`, or `open`, which a disconnect cleanup waits for before it disposes what they made. */
  #opened<T>(wire: WireSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const running = this.#using(wire, work);
    track(this.#opening, running);
    return running;
  }

  /**
   * Disposes what an `open`, `start`, or `prepare` returned after the client
   * vanished, under a cleanup deadline of its own (the disconnect's may be
   * spent by then), and fails the request, which no one reads any more.
   */
  #refuseIfAbandoned(dispose: ((options: EngineDisposeOptions) => Promise<void>) | undefined): void {
    if (!this.#abandoned) return;
    if (dispose !== undefined) {
      const signal = AbortSignal.timeout(DISCONNECT_CLEANUP_MS);
      track(this.#lateDisposals, withinCleanupBudget(dispose({ signal }), { signal, timeoutMs: DISCONNECT_CLEANUP_MS }));
    }
    throw new EngineError('INVALID_STATE', 'the client disconnected before this finished opening', { retryable: false });
  }

  /**
   * Cleans up after a client that vanished, by `deadline`: disposes every
   * handle, then every worker, then every prepared run at once, never
   * waiting first for a `prepare`, `start`, or `open` still running (their
   * signals are aborted; each disposes what it made when it finishes, by
   * `#refuseIfAbandoned`). Then waits for those requests and for every
   * dispose still running: the client's own, under their signals, and those
   * of late opens, under deadlines of their own.
   */
  async #cleanUp(deadline: AbortSignal): Promise<void> {
    const within = (work: Promise<unknown>): Promise<void> => withinCleanupBudget(work, { signal: deadline, timeoutMs: DISCONNECT_CLEANUP_MS });
    const handles = [...this.#handles.values()];
    this.#handles.clear();
    this.#staging.clear();
    await within(Promise.allSettled(handles.map(({ handle }) => attempt(() => handle.dispose({ signal: deadline })))));
    const workers = [...this.#workers.values()];
    this.#workers.clear();
    await within(Promise.allSettled(workers.map(({ worker }) => attempt(() => worker.dispose({ signal: deadline })))));
    const prepared = [...this.#prepared.values()];
    this.#prepared.clear();
    await within(Promise.allSettled(prepared.map((result) => attempt(() => result.dispose?.({ signal: deadline })))));
    await within(Promise.allSettled(this.#disposals));
    await within(Promise.allSettled(this.#opening));
    // Each bounded by its own deadline, so this loop ends.
    while (this.#lateDisposals.size > 0) await Promise.allSettled(this.#lateDisposals);
  }

  /**
   * Opens a handle under the id the client minted. Its events and failures
   * go back as notifications from the moment `open` starts, so what the
   * engine reports while it opens is not lost, and stop once it is disposed.
   */
  async #open(params: WireOpenParams, signal: AbortSignal): Promise<null> {
    const served = this.#workers.get(params.worker);
    if (served === undefined) throw new EngineError('INVALID_STATE', `no worker ${JSON.stringify(params.worker)} is started on this connection`, { retryable: false });
    if (this.#live.has(params.handle) || this.#handles.has(params.handle)) {
      throw new EngineError('INVALID_STATE', `handle ${JSON.stringify(params.handle)} is already open`, { retryable: false });
    }
    const id = params.handle;
    this.#live.add(id);
    const send = (event: EngineEvent): void => {
      if (this.#live.has(id)) this.#connection.notify(NOTIFICATIONS.event, { handle: id, event: encodeEvent(event) });
    };
    // Events leave in the order the engine reported them: one after a download waits for that download's file to be staged.
    let queue: Promise<void> = Promise.resolve();
    let queued = 0;
    const onEvent = (event: EngineEvent): void => {
      if (!this.#live.has(id)) return;
      if (event.type !== 'download' && queued === 0) {
        send(event);
        return;
      }
      // Staging starts at once, beside the files before it; only the notifications wait their turn.
      const staging = event.type === 'download' ? stage(event.path, served.stagingDir).then((staged) => ({ ...event, path: staged })) : Promise.resolve(event);
      // Its failure is the notification's, read in turn; held here so it is never an unhandled rejection meanwhile.
      staging.catch(() => undefined);
      // Tracked until its notification is sent: `flush` answers only after every download reached the client.
      const sending = queue.then(async () => send(await staging));
      queued += 1;
      queue = sending.catch(() => undefined).finally(() => {
        queued -= 1;
      });
      let pending = this.#staging.get(id);
      if (pending === undefined) this.#staging.set(id, (pending = new Set()));
      const tracked = pending;
      tracked.add(sending);
      void sending.catch(() => undefined).finally(() => tracked.delete(sending));
    };
    const onError = (error: unknown): void => {
      if (this.#live.has(id)) this.#connection.notify(NOTIFICATIONS.error, { handle: id, error: encodeError(error) });
    };
    try {
      const handle = await served.worker.open(obj({
        basicAuth: params.basicAuth,
        traced: params.traced === true ? true : undefined,
        onEvent,
        onError,
        signal,
      }));
      this.#refuseIfAbandoned((options) => handle.dispose(options));
      if (this.#workers.get(params.worker) !== served) {
        // The client disposed the worker while this opened: nothing would ever dispose the handle.
        const cleanup = AbortSignal.timeout(DISCONNECT_CLEANUP_MS);
        const disposing = withinCleanupBudget(attempt(() => handle.dispose({ signal: cleanup })), { signal: cleanup, timeoutMs: DISCONNECT_CLEANUP_MS });
        track(this.#lateDisposals, disposing);
        await disposing;
        throw new EngineError('INVALID_STATE', `worker ${JSON.stringify(params.worker)} was disposed while this handle opened`, { retryable: false });
      }
      this.#handles.set(id, { handle, workerId: params.worker });
      return null;
    } catch (cause) {
      this.#forget(id);
      throw cause;
    }
  }

  /** Waits until every download a handle reported so far has been staged and its notification sent. */
  async #drainStaging(id: string): Promise<void> {
    for (let pending = this.#staging.get(id); pending !== undefined && pending.size > 0; pending = this.#staging.get(id)) {
      await Promise.allSettled(pending);
    }
  }

  /** Answers one operation: the handle, the arguments by name, the call last; the call's signal is forgotten once it settles. */
  async #operate(spec: OperationMethod, member: (...args: unknown[]) => Promise<unknown>, params: Readonly<Record<string, unknown>>): Promise<unknown> {
    const id = String(params['handle']);
    const served = this.#handles.get(id);
    if (served === undefined) throw new EngineError('INVALID_STATE', `no handle ${JSON.stringify(id)} is open on this connection`, { retryable: false });
    const wire = params['call'] as WireCall;
    const args = spec.args.map((name) => {
      if (name === 'action' && spec.member === 'perform') return decodeLocatorAction(params[name] as WireLocatorAction);
      if (name === 'storage') return decodeStorage(params[name]);
      return params[name];
    });
    return this.#using(wire.signal, async (signal) => {
      let result: unknown;
      try {
        result = await member(served.handle, ...args, callOf(wire, signal));
      } finally {
        // A download reported before the flush reaches the client before its answer does, a failed flush's included.
        if (spec.member === 'flush') await this.#drainStaging(id);
      }
      return this.#encodeResult(spec, result, served.workerId);
    });
  }

  /** An operation's result as JSON: bytes as base64, video files staged where the client reads them. */
  async #encodeResult(spec: OperationMethod, value: unknown, workerId: string): Promise<unknown> {
    switch (spec.result) {
      case 'snapshot':
        return encodeSnapshot(value as EngineSnapshot);
      case 'png':
        return encodeScreenshot(value as Uint8Array);
      case 'storage':
        return encodeStorage(value as EngineStorageData);
      case 'video': {
        const stagingDir = this.#workers.get(workerId)?.stagingDir;
        const segments = (value ?? []) as readonly VideoSegment[];
        return Promise.all(segments.map(async (segment) => ('path' in segment && stagingDir !== undefined ? { ...segment, path: await stage(segment.path, stagingDir) } : segment)));
      }
      default:
        return value ?? null;
    }
  }


  /** A fresh opaque id for something this connection holds. */
  #mint(prefix: string): string {
    const id = `${prefix}${String(this.#nextId)}`;
    this.#nextId += 1;
    return id;
  }

  /**
   * Runs one request with the local signal for its wire signal: one per id
   * while requests that carry it run, so concurrent requests on one client
   * signal share one local signal. It is forgotten once the last of them
   * settles, so a long connection holds none for requests long done; an
   * abort after that has nothing left to reach.
   */
  async #using<T>(wire: WireSignal, work: (signal: AbortSignal) => Promise<T>, use: SignalUse = 'request'): Promise<T> {
    if (wire.aborted === true) return work(AbortSignal.abort(wire.reason === undefined ? undefined : decodeError(wire.reason)));
    let served = this.#signals.get(wire.id);
    if (served === undefined) {
      served = { controller: new AbortController(), users: 0, disposes: 0, reuses: 0 };
      this.#signals.set(wire.id, served);
    }
    const counts = (held: ServedSignal, by: number): void => {
      if (use !== 'request') held.disposes += by;
      if (use === 'reuse') held.reuses += by;
    };
    served.users += 1;
    counts(served, 1);
    const held = served;
    try {
      return await work(held.controller.signal);
    } finally {
      held.users -= 1;
      counts(held, -1);
      if (held.users === 0 && this.#signals.get(wire.id) === held) this.#signals.delete(wire.id);
    }
  }
}

/** Runs a dispose so that one that throws at once rejects instead, never skipping the disposes beside it. */
async function attempt(dispose: () => Promise<unknown> | undefined): Promise<unknown> {
  return dispose();
}

/** Holds a running promise in `set` until it settles. */
function track(set: Set<Promise<unknown>>, running: Promise<unknown>): void {
  set.add(running);
  const settle = (): void => void set.delete(running);
  running.then(settle, settle);
}

/** An operation's call, its signal the local one for its wire signal. */
function callOf(wire: WireCall, signal: AbortSignal): EngineCall {
  return {
    signal,
    timeoutMs: wire.timeoutMs,
    origin: wire.origin,
    ...(typeof wire.screenId === 'string' ? { screenId: wire.screenId } : {}),
  };
}


/**
 * Moves a file the engine wrote into the client's staging directory, when
 * that directory is on this machine, and returns where it is now. A file
 * already in it, or a directory this machine cannot see (a server on another
 * machine), leaves the path as the engine gave it: the client refuses a path
 * outside its staging directory.
 */
async function stage(file: string, stagingDir: string): Promise<string> {
  try {
    if (!path.isAbsolute(file) || isStrictlyInside(stagingDir, file)) return file;
    if (!(await stat(stagingDir)).isDirectory()) return file;
    const target = path.join(stagingDir, `${randomBytes(6).toString('hex')}-${path.basename(file)}`);
    try {
      await rename(file, target);
    } catch (cause) {
      if ((cause as { code?: unknown }).code !== 'EXDEV') throw cause;
      await copyFile(file, target);
      await rm(file, { force: true });
    }
    return target;
  } catch {
    return file;
  }
}
