import { ConfigurationError, EngineError } from '@e2e-dev/core/engine';
import { deviceTransport, namedSecrets, RejectedField, requestHeaders, serverUrl, withoutSecrets, type JsonObject, type WebDriverTransport } from '../bindings.ts';
import { obj } from '../objects.ts';
import type { DriverCall } from '../driver.ts';
import type { MobilePlatform } from '../options.ts';
import type { DriverErrorCode, DriverFailure, Envelope } from '../wire.ts';

export type Method = 'GET' | 'POST' | 'DELETE';

interface Command {
  readonly method: Method;
  readonly path: string;
  readonly body?: JsonObject;
  readonly mutates: boolean;
}

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_MESSAGE = 500;

const ERROR_CODES: Readonly<Record<string, DriverErrorCode>> = {
  'stale element reference': 'ELEMENT_NOT_FOUND',
  'no such element': 'ELEMENT_NOT_FOUND',
  'no such alert': 'ELEMENT_NOT_FOUND',
  'element not interactable': 'ELEMENT_NOT_ACTIONABLE',
  'element click intercepted': 'ELEMENT_NOT_ACTIONABLE',
  'invalid element state': 'ELEMENT_NOT_ACTIONABLE',
  'move target out of bounds': 'ELEMENT_NOT_ACTIONABLE',
  'invalid argument': 'INVALID_ARGUMENT',
  'unknown command': 'UNSUPPORTED_CAPABILITY',
  'unknown method': 'UNSUPPORTED_CAPABILITY',
  'unsupported operation': 'UNSUPPORTED_CAPABILITY',
  'script timeout': 'TIMEOUT',
  timeout: 'TIMEOUT',
};

const NOTHING_DONE: ReadonlySet<DriverErrorCode> = new Set(['ELEMENT_NOT_FOUND', 'INVALID_ARGUMENT', 'UNSUPPORTED_CAPABILITY', 'APP_NOT_INSTALLED']);

const NO_SESSION = 'invalid session id';

const NOT_SUPPORTED = /\b(?:not (?:yet )?(?:supported|implemented)|unsupported|unknown (?:mobile )?command|only (?:supported|available) (?:on|for))\b/i;
const NOT_INSTALLED = /\b(?:not installed|(?:app(?:lication)?|bundle|package)\b.*\bis unknown|does not exist on|FBSOpenApplicationServiceErrorDomain error 4)\b/i;

function endpoint(base: string, path: string): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path}`;
  return url.href;
}

function failure(code: DriverErrorCode, message: string, delivered: boolean): { readonly ok: false; readonly error: DriverFailure } {
  return { ok: false, error: { code, message, delivered, retryable: false } };
}

async function boundedText(response: Response): Promise<string> {
  if (response.body === null) return '';
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    length += chunk.byteLength;
    if (length > MAX_RESPONSE_BYTES) throw new Error(`the answer is larger than ${MAX_RESPONSE_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function fieldOf(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Readonly<Record<string, unknown>>)[name] : undefined;
}

function reported(answer: unknown, status: number): { readonly error: string; readonly message: string } | undefined {
  const value = fieldOf(answer, 'value');
  const error = fieldOf(value, 'error');
  const message = fieldOf(value, 'message');
  if (typeof error === 'string') return { error, message: typeof message === 'string' ? message : error };
  if (status >= 200 && status < 300) return undefined;
  return { error: status === 404 ? 'unknown command' : 'unknown error', message: typeof message === 'string' ? message : `the server answered HTTP ${status}` };
}

function codeOf({ error, message }: { readonly error: string; readonly message: string }): DriverErrorCode {
  const known = ERROR_CODES[error];
  if (known !== undefined) return known;
  if (NOT_INSTALLED.test(message)) return 'APP_NOT_INSTALLED';
  return NOT_SUPPORTED.test(message) ? 'UNSUPPORTED_CAPABILITY' : 'ENGINE_FAILURE';
}

function firstLine(message: string): string {
  return (message.split('\n')[0] ?? '').slice(0, MAX_MESSAGE);
}

export async function request(
  { url, headers }: Pick<WebDriverTransport, 'url' | 'headers'>,
  { method, path, body, mutates }: Command,
  { signal, timeoutMs }: DriverCall,
  redact: (message: string) => string,
): Promise<Envelope<unknown>> {
  if (signal.aborted) return failure('CANCELLED', 'the call was cancelled before it was sent', false);
  const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs)));
  let status: number;
  let text: string;
  try {
    const response = await fetch(endpoint(url, path), {
      method,
      redirect: 'error',
      signal: AbortSignal.any([signal, timeout]),
      headers: { accept: 'application/json', ...headers, ...(method === 'POST' ? { 'content-type': 'application/json; charset=utf-8' } : {}) },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    ({ status } = response);
    text = await boundedText(response);
  } catch (cause) {
    if (signal.aborted) return failure('CANCELLED', 'the call was cancelled', mutates);
    if (timeout.aborted) return failure('TIMEOUT', 'the WebDriver server did not answer in time', mutates);
    const reason = cause instanceof Error && cause.cause instanceof Error ? cause.cause.message : (cause as Error).message;
    const { code } = (cause instanceof Error && cause.cause instanceof Error ? cause.cause : {}) as NodeJS.ErrnoException;
    return failure('ENGINE_FAILURE', `the WebDriver server cannot be reached: ${firstLine(redact(reason))}`, mutates && code !== 'ECONNREFUSED' && code !== 'ENOTFOUND');
  }
  let answer: unknown;
  try {
    answer = text === '' ? { value: null } : JSON.parse(text);
  } catch {
    return failure(status === 404 || status === 405 ? 'UNSUPPORTED_CAPABILITY' : 'ENGINE_FAILURE', `the WebDriver server answered HTTP ${status} without JSON`, mutates && status !== 404 && status !== 405);
  }
  const refusal = reported(answer, status);
  if (refusal !== undefined) {
    const code = codeOf(refusal);
    const { error, message } = refusal;
    const reason = message.includes(error) || error === 'unknown error' ? message : `${error}: ${message}`;
    return failure(code, firstLine(redact(reason)), mutates && error !== NO_SESSION && !NOTHING_DONE.has(code));
  }
  return { ok: true, value: answer };
}

/** The Appium server and app `createWebDriverSession` asks for. */
export interface WebDriverSessionRequest {
  /** Base URL of the server, its path prefix (`/wd/hub`) and query included. HTTPS, or HTTP on loopback. */
  readonly url: string;
  /** Headers of every request, such as `authorization`. They go to this server alone. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly platform: MobilePlatform;
  /** W3C capabilities, sent as `alwaysMatch`. */
  readonly capabilities: JsonObject;
}

/** An open WebDriver session: the transport a lease returns, and the capabilities the server settled on. */
export interface WebDriverSession {
  readonly transport: WebDriverTransport;
  readonly capabilities: JsonObject;
}

const CREATE_TIMEOUT_MS = 10 * 60_000;
const DELETE_TIMEOUT_MS = 60_000;

function checked<T>(read: () => T): T {
  try {
    return read();
  } catch (cause) {
    if (cause instanceof RejectedField) throw new ConfigurationError('INVALID_CONFIG', `WebDriver session: ${cause.message}`);
    throw cause;
  }
}

function refused(operation: string, error: DriverFailure): EngineError {
  const codes: Partial<Record<DriverErrorCode, EngineError['code']>> = { CANCELLED: 'CANCELLED', TIMEOUT: 'OPERATION_TIMEOUT' };
  const unknown = error.delivered ? '. The server may have opened a session all the same: find it by the name in its capabilities before asking for another' : '';
  return new EngineError(codes[error.code] ?? 'ENGINE_FAILURE', `${operation} failed: ${error.message}${unknown}`, { retryable: false });
}

/**
 * Opens a W3C WebDriver session for a device provider's `acquire`. Sent once:
 * a request that timed out may still have opened a session, so it is never
 * sent again.
 */
export async function createWebDriverSession({ url, headers, platform, capabilities }: WebDriverSessionRequest, signal: AbortSignal): Promise<WebDriverSession> {
  const server = checked(() => obj({ url: serverUrl(url), headers: headers === undefined ? undefined : requestHeaders(headers) }));
  const pending: WebDriverTransport = { kind: 'webdriver', platform, sessionId: '', ...server };
  const secrets = namedSecrets(capabilities);
  const redact = (message: string): string => withoutSecrets(message, pending, secrets);
  const answer = await request(server, { method: 'POST', path: 'session', body: { capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } }, mutates: true }, { signal, timeoutMs: CREATE_TIMEOUT_MS }, redact);
  if (!answer.ok) throw refused('opening a WebDriver session', answer.error);
  const value = fieldOf(answer.value, 'value');
  const sessionId = fieldOf(value, 'sessionId') ?? fieldOf(answer.value, 'sessionId');
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new EngineError('ENGINE_FAILURE', 'opening a WebDriver session failed: the server answered without a session id', { retryable: false });
  }
  const transport = checked(() => deviceTransport({ ...pending, sessionId }, platform)) as WebDriverTransport;
  const negotiated = fieldOf(value, 'capabilities');
  return { transport, capabilities: typeof negotiated === 'object' && negotiated !== null ? (negotiated as JsonObject) : {} };
}

/** Ends a session `createWebDriverSession` opened, for a device provider's `release`. One that already ended is fine. */
export async function deleteWebDriverSession(given: WebDriverTransport, signal: AbortSignal): Promise<void> {
  const transport = checked(() => deviceTransport(given, given.platform)) as WebDriverTransport;
  const { sessionId } = transport;
  const answer = await request(
    transport,
    { method: 'DELETE', path: `session/${encodeURIComponent(sessionId)}`, mutates: true },
    { signal, timeoutMs: DELETE_TIMEOUT_MS },
    (message) => withoutSecrets(message, transport),
  );
  if (answer.ok || /\binvalid session id\b|\bsession\b.*\b(?:not (?:found|started|exist)|terminated|does not exist|already)\b/i.test(answer.error.message)) return;
  throw refused('closing a WebDriver session', { ...answer.error, delivered: false });
}
