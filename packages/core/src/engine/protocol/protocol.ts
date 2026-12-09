/**
 * The engine protocol: the engine contract as messages, so an engine can run
 * in another process, on another machine, or be written in another language.
 * It follows the Language Server Protocol: the base layer is LSP's
 * (`connection.ts`), a connection opens with `initialize`/`initialized` and
 * ends with `shutdown`/`exit`, and the server announces what it answers in
 * its manifest the way a language server announces its capabilities.
 *
 * The lifecycle crosses as fixed methods (`lifecycle/start`, `worker/open`,
 * `handle/dispose`, ...) and each optional engine member as one request whose
 * params are the member's arguments by name: the handle as the opaque id
 * `worker/open` named, the `EngineCall` as `call`. The harness is the client;
 * the engine is the server. What an engine reports unprompted (`onNotice`,
 * `onEvent`, `onError`) crosses as server-to-client notifications. An
 * `AbortSignal` crosses as an id the client aborts with a `$/abort`
 * notification; bytes (pixels, screenshots, storage, file payloads) cross as
 * base64.
 */

import { E2EError, ConfigurationError, ERROR_CATEGORIES, InfrastructureError, TestError, asEngineError, isE2EError } from '../../internal/errors.ts';
import { ENGINE_ERROR_CODES, EngineError, type EngineErrorCode, type EngineSpiVersion, type LocatorAction, type LocatorActionKind, type PointerActionKind } from '../contract.ts';
import type { EngineApp, EngineAppDeclaration, EngineEvent, EngineHandle, EngineSnapshot, EngineStorageData, ObservationPixels } from '../index.ts';
import { RPC_ERRORS, isRpcErrorObject, type RpcErrorObject } from './connection.ts';

/** The protocol version this runner speaks; `initialize` refuses any other. */
export const ENGINE_PROTOCOL_VERSION = 2;

/**
 * A method that carries one engine operation: the member it calls and that
 * member's arguments between the handle and the call, by name, in order.
 */
export interface OperationMethod {
  readonly kind: 'operation';
  /** The engine member: a top-level one (`observe`) or a hook of a group (`keyboard.type`). */
  readonly member: string;
  /** The member's arguments after the handle and before the call, named as the params carry them. */
  readonly args: readonly string[];
  /** A result the client decodes rather than passes through: a base64 PNG, or video files it checks. */
  readonly result?: 'snapshot' | 'png' | 'storage' | 'video';
}

/** A method that carries one optional run-level hook: `prepare` or `doctor`. */
export interface HookMethod {
  readonly kind: 'hook';
  readonly member: 'prepare' | 'doctor';
}

const operation = (member: string, args: readonly string[], result?: OperationMethod['result']): OperationMethod =>
  result === undefined ? { kind: 'operation', member, args } : { kind: 'operation', member, args, result };

/**
 * Every optional engine method a server may answer, one per optional engine
 * member: the one table the manifest, the client, and the server are all
 * read off. The lifecycle every engine has crosses as `LIFECYCLE_METHODS`.
 */
export const METHODS = {
  'lifecycle/prepare': { kind: 'hook', member: 'prepare' },
  'lifecycle/doctor': { kind: 'hook', member: 'doctor' },
  'engine/observe': operation('observe', ['options'], 'snapshot'),
  'engine/locate': operation('locate', ['expression']),
  'engine/perform': operation('perform', ['ref', 'action']),
  'engine/performAt': operation('performAt', ['point', 'action']),
  'engine/readStyle': operation('readStyle', ['ref', 'properties']),
  'engine/measureViewportIntersection': operation('measureViewportIntersection', ['ref']),
  'engine/info': operation('info', []),
  'engine/navigate': operation('navigate', ['options']),
  'engine/back': operation('back', []),
  'engine/resize': operation('resize', ['size']),
  'engine/restart': operation('restart', []),
  'engine/reset': operation('reset', []),
  'engine/flush': operation('flush', []),
  'keyboard/type': operation('keyboard.type', ['options']),
  'keyboard/press': operation('keyboard.press', ['options']),
  'keyboard/dismiss': operation('keyboard.dismiss', []),
  'screens/list': operation('screens.list', []),
  'screens/focus': operation('screens.focus', ['options']),
  'screens/close': operation('screens.close', ['options']),
  'screens/open': operation('screens.open', []),
  'storage/get': operation('storage.get', [], 'storage'),
  'storage/set': operation('storage.set', ['storage']),
  'artifacts/screenshot': operation('artifacts.screenshot', ['options'], 'png'),
  'artifacts/startVideo': operation('artifacts.startVideo', []),
  'artifacts/stopVideo': operation('artifacts.stopVideo', [], 'video'),
} as const satisfies Readonly<Record<string, OperationMethod | HookMethod>>;

/** One optional engine method. */
export type EngineMethod = keyof typeof METHODS;

/** Every optional engine method a server may answer, in protocol order. */
export const ENGINE_METHODS = Object.freeze(Object.keys(METHODS)) as readonly EngineMethod[];

/**
 * The lifecycle every server answers, whatever its engine declares:
 * `lifecycle/prepareDispose` with `lifecycle/prepare`, the rest always.
 */
export const LIFECYCLE_METHODS = {
  prepareDispose: 'lifecycle/prepareDispose',
  start: 'lifecycle/start',
  open: 'worker/open',
  workerDispose: 'worker/dispose',
  handleDispose: 'handle/dispose',
} as const;

/** Server-to-client notifications. */
export const NOTIFICATIONS = {
  /** `{ line }`: one line of the connection's hook (`doctor`, `prepare`, `start`) for its `onNotice`. */
  notice: 'engine/notice',
  /** `{ handle, event }`: one `EngineEvent` of a handle for its `onEvent`. */
  event: 'handle/event',
  /** `{ handle, error }`: one failure of a handle for its `onError`, as an error object. */
  error: 'handle/error',
} as const;

/** An engine member's function, read off a `member` path of `METHODS`; undefined when the engine lacks it. */
export function engineMember(engine: EngineHandle, member: string): ((...args: unknown[]) => Promise<unknown>) | undefined {
  const [group, hook] = member.split('.') as [string, string | undefined];
  const owner: unknown = hook === undefined ? engine : Reflect.get(engine, group);
  const fn = typeof owner === 'object' && owner !== null ? (owner as Record<string, unknown>)[hook ?? group] : undefined;
  return typeof fn === 'function' ? (fn as (...args: unknown[]) => Promise<unknown>) : undefined;
}

/** What `perform` and `performAt` honor, on the wire as in the engine. */
export interface WireActions {
  readonly kinds: readonly LocatorActionKind[];
  readonly modifiers?: boolean;
}

/**
 * What an engine server is, as JSON: the static members of an engine and
 * the optional methods it answers. The client declares it at config load,
 * where the harness needs an engine's capabilities synchronously, and the
 * server returns its own from `initialize`; the two must agree.
 */
export interface EngineManifest {
  readonly name: string;
  readonly version: string;
  readonly spiVersion: EngineSpiVersion;
  readonly platform: string;
  /** The optional engine methods the server answers; a method left out is a capability the engine lacks. */
  readonly methods: readonly EngineMethod[];
  /** Required with `engine/perform`; see `Engine.actions`. */
  readonly actions?: WireActions;
  /** Required with `engine/performAt`; see `Engine.pointerActions`. */
  readonly pointerActions?: { readonly kinds: readonly PointerActionKind[] };
}

/** What a connection serves: a run's provisioning, a worker, or `e2e doctor`'s checks. */
export type ConnectionRole = 'run' | 'worker' | 'doctor';

/** Params of `initialize`. */
export interface InitializeParams {
  readonly protocolVersion: number;
  readonly clientInfo: { readonly name: string; readonly version: string };
  /**
   * `run` for a `prepare` connection, which carries `prepare` and its
   * dispose; `worker` for a `start` connection, which carries the worker,
   * its handles, and every operation; `doctor` for `e2e doctor`'s, which
   * carries `doctor` alone and must not install, launch, or lease anything.
   */
  readonly role: ConnectionRole;
  /** Engine options the config passed through, as JSON. */
  readonly initializationOptions?: unknown;
}

/** Result of `initialize`. */
export interface InitializeResult {
  readonly protocolVersion: number;
  readonly manifest: EngineManifest;
}

/**
 * An `AbortSignal` on the wire. The client mints one id per signal and sends
 * `$/abort` with it once the signal aborts; a signal already aborted when it
 * is sent says so itself. `reason` is the abort reason as an error object
 * (an `EngineCall`'s `OPERATION_TIMEOUT` among them), so an engine that
 * rethrows `signal.reason` raises what it would in process.
 */
export interface WireSignal {
  readonly id: number;
  readonly aborted?: true;
  readonly reason?: RpcErrorObject;
}

/** `EngineCall` on the wire. */
export interface WireCall {
  readonly signal: WireSignal;
  readonly timeoutMs: number;
  readonly origin: 'test' | 'agent';
  readonly screenId?: string;
}

/** `EngineDisposeOptions` on the wire. */
export interface WireDispose {
  readonly signal: WireSignal;
  readonly timeoutMs?: number;
  /** Live while the replacement may keep what this dispose leaves; `$/abort` revokes it. */
  readonly reuseSignal?: WireSignal;
}

/**
 * `EngineApp` on the wire: the declaration without `basicAuth`, whose
 * password may be a secret handle; an engine across the protocol receives
 * the resolved credentials on `worker/open`, as every engine does.
 */
export type WireApp = Omit<EngineApp, 'declared'> & { readonly declared: Omit<EngineAppDeclaration, 'basicAuth'> };

/** Params of `lifecycle/prepare`. */
export interface WirePrepareParams {
  readonly runId: string;
  readonly targetName: string;
  readonly app: WireApp;
  readonly projectRoot: string;
  readonly headed: boolean;
  readonly maxWorkers: number;
  readonly signal: WireSignal;
}

/** Params of `lifecycle/doctor`. */
export interface WireDoctorParams {
  readonly app: WireApp;
  readonly projectRoot: string;
  readonly headed: boolean;
  readonly signal: WireSignal;
}

/** Params of `lifecycle/start`. */
export interface WireStartParams {
  readonly app: WireApp;
  readonly projectRoot: string;
  /** This worker's entry of what `prepare` returned, as JSON. */
  readonly worker?: unknown;
  readonly headed: boolean;
  readonly signal: WireSignal;
  /**
   * A directory the client made for this worker. A file the server hands
   * back by path (a video segment, a download) must be in it: the client
   * refuses any other path. `serveEngine` moves its engine's files there
   * when the directory is on its disk; a server on another machine writes
   * them there itself, through a shared mount or a transport that stages
   * them.
   */
  readonly stagingDir: string;
}

/** Params of `worker/open`. The client mints `handle`, so events the engine reports while it opens reach the right handle. */
export interface WireOpenParams {
  readonly worker: string;
  readonly handle: string;
  readonly basicAuth?: { readonly username: string; readonly password: string };
  readonly traced?: boolean;
  readonly signal: WireSignal;
}

/** `ObservationPixels` on the wire: `data` is base64. */
export type WirePixels = Omit<ObservationPixels, 'data'> & { readonly data: string };

/** `EngineSnapshot` on the wire. */
export type WireSnapshot = Omit<EngineSnapshot, 'pixels'> & { readonly pixels?: WirePixels };

/** `EngineStorageData` on the wire: `data` is base64. */
export interface WireStorage {
  readonly data: string;
  readonly expiresAt?: string;
}

/** `EngineEvent` on the wire: a snapshot's pixels as base64. */
export type WireEvent = Exclude<EngineEvent, { type: 'snapshot' }> | { readonly type: 'snapshot'; readonly snapshot: WireSnapshot };

type FilePayloadAction = Extract<LocatorAction, { kind: 'setInputFilePayloads' }>;

/** Locator actions on the wire: file bytes, like snapshot pixels, cross as base64. */
export type WireLocatorAction = Exclude<LocatorAction, FilePayloadAction> | {
  readonly kind: 'setInputFilePayloads';
  readonly files: readonly (Omit<FilePayloadAction['files'][number], 'buffer'> & { readonly buffer: string })[];
};

/** `artifacts/screenshot` on the wire: the PNG as base64, its media type named. */
export interface WireScreenshot {
  readonly data: string;
  readonly mediaType: 'image/png';
}

/** Standard padded base64 check without regex backtracking on multi-megabyte payloads. */
function isBase64(text: string): boolean {
  const { length } = text;
  if (length === 0) return true;
  if (length % 4 !== 0) return false;
  let end = length;
  if (text.charCodeAt(end - 1) === 61) {
    end -= 1;
    if (text.charCodeAt(end - 1) === 61) end -= 1;
  }
  for (let index = 0; index < end; index += 1) {
    const code = text.charCodeAt(index);
    const valid =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47;
    if (!valid) return false;
  }
  return true;
}

/** Bytes as base64. */
export function encodeBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

/** Base64 as bytes; anything else fails with `ENGINE_FAILURE`. */
export function decodeBytes(base64: string): Uint8Array {
  if (!isBase64(base64)) throw new EngineError('ENGINE_FAILURE', 'engine protocol bytes are not base64', { retryable: false });
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

/** Encodes a screenshot for the wire. */
export function encodeScreenshot(png: Uint8Array): WireScreenshot {
  return { data: encodeBytes(png), mediaType: 'image/png' };
}

/** Decodes a screenshot off the wire: base64 PNG data, named `image/png`, or `ENGINE_FAILURE`. */
export function decodeScreenshot(wire: unknown): Uint8Array {
  const { data, mediaType } = (typeof wire === 'object' && wire !== null ? wire : {}) as Partial<Record<keyof WireScreenshot, unknown>>;
  if (typeof data !== 'string' || mediaType !== 'image/png') {
    throw new EngineError('ENGINE_FAILURE', 'engine server answered artifacts/screenshot without base64 data of media type image/png', { retryable: false });
  }
  return decodeBytes(data);
}

/** Encodes file payload bytes without changing other locator actions. */
export function encodeLocatorAction(action: LocatorAction): WireLocatorAction {
  if (action.kind !== 'setInputFilePayloads') return action;
  return { ...action, files: action.files.map((file) => ({ ...file, buffer: encodeBytes(file.buffer) })) };
}

/** Restores file payload bytes at the engine protocol boundary. */
export function decodeLocatorAction(action: WireLocatorAction): LocatorAction {
  if (action.kind !== 'setInputFilePayloads') return action;
  return { ...action, files: action.files.map((file) => ({ ...file, buffer: decodeBytes(file.buffer) })) };
}

/** Encodes an app for the wire, leaving out `basicAuth`; see `WireApp`. */
export function encodeApp(app: EngineApp): WireApp {
  const { basicAuth: _basicAuth, ...declared } = app.declared;
  return { ...app, declared };
}

/** Encodes storage for the wire. */
export function encodeStorage(storage: EngineStorageData): WireStorage {
  return { data: encodeBytes(storage.data), ...(storage.expiresAt === undefined ? {} : { expiresAt: storage.expiresAt }) };
}

/** Decodes storage off the wire, held to its shape. */
export function decodeStorage(wire: unknown): EngineStorageData {
  const { data, expiresAt } = (typeof wire === 'object' && wire !== null ? wire : {}) as Partial<Record<keyof WireStorage, unknown>>;
  if (typeof data !== 'string' || (expiresAt !== undefined && typeof expiresAt !== 'string')) {
    throw new EngineError('ENGINE_FAILURE', 'engine server answered storage without base64 data', { retryable: false });
  }
  return { data: decodeBytes(data), ...(expiresAt === undefined ? {} : { expiresAt }) };
}

/** Params of `$/abort`. */
export interface AbortParams {
  readonly id: number;
  readonly reason?: RpcErrorObject;
}

/**
 * Encodes an abort reason, or nothing for the platform's own `AbortError`,
 * which the receiving side reproduces by aborting without a reason.
 */
export function encodeAbortReason(reason: unknown): RpcErrorObject | undefined {
  if (reason instanceof DOMException && reason.name === 'AbortError') return undefined;
  return reason === undefined ? undefined : encodeError(reason);
}

/** Encodes a snapshot for the wire. */
export function encodeSnapshot(snapshot: EngineSnapshot): WireSnapshot {
  const { pixels, ...rest } = snapshot;
  if (pixels === undefined) return rest;
  return { ...rest, pixels: { ...pixels, data: encodeBytes(pixels.data) } };
}

/** Decodes a snapshot off the wire. */
export function decodeSnapshot(wire: WireSnapshot): EngineSnapshot {
  const { pixels, ...rest } = wire;
  if (pixels === undefined) return rest;
  return { ...rest, pixels: { ...pixels, data: decodeBytes(pixels.data) } };
}

/** Encodes an event for the wire. */
export function encodeEvent(event: EngineEvent): WireEvent {
  return event.type === 'snapshot' ? { type: 'snapshot', snapshot: encodeSnapshot(event.snapshot) } : event;
}

/** Decodes an event off the wire. */
export function decodeEvent(wire: WireEvent): EngineEvent {
  return wire.type === 'snapshot' ? { type: 'snapshot', snapshot: decodeSnapshot(wire.snapshot) } : wire;
}

/** Where an error came from, carried beside any error so a report shows the engine's own stack and causes. */
interface WireTrace {
  readonly stack?: string;
  /** A Node error's own code, such as `ECONNREFUSED`, for a plain error. */
  readonly errno?: string;
  readonly cause?: RpcErrorObject;
}

/** The e2e error a failed engine method carries in its JSON-RPC error's `data`. */
type WireErrorData =
  | { readonly type: 'engine'; readonly code: EngineErrorCode; readonly retryable: boolean }
  | {
      readonly type: 'e2e';
      readonly category: E2EError['category'];
      readonly code: string;
      readonly retryable: boolean;
      readonly details?: E2EError['details'];
    };

/** How deep a cause chain crosses, as deep as a report describes one. */
const MAX_WIRE_CAUSES = 3;

/** Bytes of a stack that cross, as many as a report keeps. */
const MAX_WIRE_STACK = 65_536;

/**
 * Encodes what an engine member threw. An `EngineError` and a harness error
 * keep their code and category, so the harness classifies a remote failure
 * exactly as a local one; anything else crosses as its message, which the
 * harness treats as an infrastructure failure, as it does locally. Every
 * error keeps its stack and its first causes.
 */
export function encodeError(cause: unknown, depth = 0): RpcErrorObject {
  const message = cause instanceof Error ? cause.message : String(cause);
  const trace = encodeTrace(cause, depth);
  const engine = asEngineError(cause);
  if (engine !== undefined) {
    return { code: RPC_ERRORS.engineError, message, data: { type: 'engine', code: engine.code, retryable: engine.retryable, ...trace } };
  }
  if (isE2EError(cause)) {
    const { details } = cause;
    return {
      code: RPC_ERRORS.engineError,
      message,
      data: {
        type: 'e2e',
        category: cause.category,
        code: cause.code,
        retryable: cause.retryable,
        ...(details === undefined ? {} : { details }),
        ...trace,
      },
    };
  }
  const errno = cause instanceof Error ? (cause as { code?: unknown }).code : undefined;
  const plain = { ...trace, ...(typeof errno === 'string' ? { errno } : {}) };
  return { code: RPC_ERRORS.internalError, message, ...(Object.keys(plain).length === 0 ? {} : { data: plain }) };
}

function encodeTrace(cause: unknown, depth: number): WireTrace {
  if (!(cause instanceof Error)) return {};
  return {
    ...(cause.stack === undefined ? {} : { stack: cause.stack.slice(0, MAX_WIRE_STACK) }),
    ...(cause.cause === undefined || depth >= MAX_WIRE_CAUSES ? {} : { cause: encodeError(cause.cause, depth + 1) }),
  };
}

/** The e2e error in a response's `data`, or undefined for anything off the wire format, which then decodes as a plain error. */
function wireErrorData(data: unknown): WireErrorData | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { type, code, category, retryable } = data as Record<string, unknown>;
  if (typeof retryable !== 'boolean') return undefined;
  if (type === 'engine') return (ENGINE_ERROR_CODES as readonly unknown[]).includes(code) ? (data as WireErrorData) : undefined;
  if (type === 'e2e') return typeof code === 'string' && ERROR_CATEGORIES.has(category) ? (data as WireErrorData) : undefined;
  return undefined;
}

/** Decodes an error response into the error the engine member threw, with the stack and causes it crossed with. */
export function decodeError(error: RpcErrorObject, depth = 0): Error {
  const decoded = decodeClassified(error);
  if (typeof error.data !== 'object' || error.data === null) return decoded;
  const { stack, errno, cause } = error.data as Record<string, unknown>;
  if (typeof stack === 'string') decoded.stack = stack;
  if (typeof errno === 'string' && decoded.constructor === Error) Object.assign(decoded, { code: errno });
  if (isRpcErrorObject(cause) && depth < MAX_WIRE_CAUSES) {
    Object.defineProperty(decoded, 'cause', { value: decodeError(cause, depth + 1), writable: true, configurable: true, enumerable: false });
  }
  return decoded;
}

function decodeClassified(error: RpcErrorObject): Error {
  const data = wireErrorData(error.data);
  if (error.code === RPC_ERRORS.engineError && data?.type === 'engine') {
    return new EngineError(data.code, error.message, { retryable: data.retryable });
  }
  if (error.code === RPC_ERRORS.engineError && data?.type === 'e2e') {
    const options = data.details === undefined ? {} : { details: data.details };
    switch (data.category) {
      case 'test':
        return new TestError(data.code, error.message, { ...options, retryable: data.retryable });
      case 'configuration':
        return new ConfigurationError(data.code, error.message, options);
      case 'infrastructure':
        return data.retryable
          ? new E2EError('infrastructure', data.code, error.message, { ...options, retryable: true })
          : new InfrastructureError(data.code, error.message, options);
      default:
        return new E2EError(data.category, data.code, error.message, { ...options, retryable: data.retryable });
    }
  }
  return new Error(error.message);
}
