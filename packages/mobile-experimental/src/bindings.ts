import type { MobileAppDeclaration } from './app.ts';
import { obj } from './objects.ts';
import type { MobilePlatform } from './options.ts';

/** JSON data: what a lease may carry between processes. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/**
 * How a worker reaches a leased device. JSON data only, since it travels to
 * the worker in another process.
 *
 * - `adb`: an Android device an ADB server lists as `serial`. The server is
 *   the local one unless `adbHost` and `adbPort` name another.
 * - `ios-xctest`: an e2e XCTest runner that already runs on the device, with
 *   the secret it was started with as `token`: visible ASCII, no spaces.
 * - `webdriver`: a W3C WebDriver session an Appium server has open.
 *   `createWebDriverSession` from `@e2e-dev/mobile-experimental/webdriver` makes one.
 * - `custom`: anything else. The provider's own `connect()` turns `data` into
 *   a driver.
 *
 * `adbHost`, `host`, and an `http:` WebDriver URL must be on loopback, since
 * what they carry is not encrypted: put a tunnel in front of a remote one.
 */
export type DeviceTransport =
  | { readonly kind: 'adb'; readonly serial: string; readonly adbHost?: string; readonly adbPort?: number }
  | { readonly kind: 'ios-xctest'; readonly host: string; readonly port: number; readonly token: string; readonly udid?: string; readonly http?: boolean }
  | { readonly kind: 'webdriver'; readonly url: string; readonly sessionId: string; readonly headers?: Readonly<Record<string, string>>; readonly platform: MobilePlatform }
  | { readonly kind: 'custom'; readonly platform: MobilePlatform; readonly data: JsonObject };

export type WebDriverTransport = Extract<DeviceTransport, { kind: 'webdriver' }>;

/** What one worker slot drives; `{}` leaves the choice of a local device to the engine. */
export interface SlotBinding {
  /** Device to select by name; absent, `deviceId` selects one, or the engine picks a booted one. */
  readonly device?: string | undefined;
  /** Device to select by its id: a simulator or iPhone's UDID, or an Android serial. */
  readonly deviceId?: string | undefined;
  /** How to reach a leased device; absent, the device is local. */
  readonly transport?: DeviceTransport | undefined;
  /** The app installed from `appPath` before the worker started, so the worker installs nothing and opens this. */
  readonly installedApp?: string | undefined;
  /** The slot's provider lease id, for the provider's `connect`, `record`, and `storage`. */
  readonly leaseId?: string | undefined;
  /** What the provider put on the lease to find it again, such as names at its service. */
  readonly metadata?: Readonly<Record<string, string>> | undefined;
}

/** One device a worker drives. JSON only, since `start` can run in a different process. */
export interface MobileResource {
  /** The device, and how to reach it. */
  readonly binding: SlotBinding;
  /** The session's name, made from the run and the slot. */
  readonly session: string;
  /** The run, for a device provider's recording of the lease. */
  readonly runId: string;
  /** The target, for a device provider's recording of the lease. */
  readonly targetName: string;
  /** Shared by replacement workers even if their temporary directories differ. */
  readonly receiptDir?: string | undefined;
}

export interface PoolPrepareInfo {
  readonly runId: string;
  readonly targetName: string;
  readonly app: MobileAppDeclaration;
  readonly projectRoot: string;
  readonly slots: number;
  readonly device?: string | undefined;
  readonly reservedDevices?: ReadonlySet<string> | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

export function deviceKey(binding: Pick<SlotBinding, 'device' | 'deviceId'>): string | undefined {
  return binding.deviceId ?? binding.device;
}

export function deviceLabel(binding: Pick<SlotBinding, 'device' | 'deviceId'> | undefined): string | undefined {
  return binding?.device ?? binding?.deviceId;
}

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const EMULATOR_SERIAL = /^emulator-\d+$/;
const APKSIM_ID = /^apksim:/;

export function reservationId(platform: MobilePlatform, id: string): string {
  return platform === 'ios' && UDID.test(id) ? id.toUpperCase() : id;
}

export function isEmulatorSerial(id: string): boolean {
  return EMULATOR_SERIAL.test(id);
}

export function isApksimId(id: string): boolean {
  return APKSIM_ID.test(id);
}

export function readsAsDeviceId(device: string): boolean {
  return UDID.test(device) || isEmulatorSerial(device) || isApksimId(device);
}

export function pinnedApp(app: Pick<MobileAppDeclaration, 'bundleId'>, installedApp: string | undefined): string | undefined {
  return app.bundleId ?? installedApp;
}

const MAX_TEXT = 4_096;
const MAX_HEADERS = 64;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_BYTES = 64 * 1024;

type Fields = Readonly<Record<string, unknown>>;

export class RejectedField extends Error {}

function reject(problem: string): never {
  throw new RejectedField(problem);
}

function isPlainObject(value: unknown): value is Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function fieldsOf(value: unknown, name: string): Fields {
  return isPlainObject(value) ? value : reject(`${name} must be an object`);
}

function knownKeys(fields: Fields, keys: readonly string[], name: string): void {
  const unknown = Object.keys(fields).find((key) => fields[key] !== undefined && !keys.includes(key));
  if (unknown !== undefined) reject(`${name} has an unknown field ${JSON.stringify(unknown.slice(0, 64))}`);
}

// oxlint-disable-next-line no-control-regex -- control characters are exactly what a transport field must not carry
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/;

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || value === '') return reject(`${name} must be a non-empty string`);
  if (value.length > MAX_TEXT) return reject(`${name} is longer than ${MAX_TEXT} characters`);
  if (CONTROL_CHARACTERS.test(value)) return reject(`${name} has a control character`);
  return value;
}

const ASCII_GRAPHIC = /^[\x21-\x7E]+$/;

function runnerToken(value: unknown): string {
  const token = text(value, 'transport.token');
  return ASCII_GRAPHIC.test(token) ? token : reject('transport.token must be visible ASCII characters without spaces');
}

function sessionIdOf(value: unknown): string {
  const id = text(value, 'transport.sessionId');
  return /^\.{1,2}$/.test(id) ? reject('transport.sessionId is not a session id') : id;
}

function optional<T>(value: unknown, read: (value: unknown) => T): T | undefined {
  return value === undefined ? undefined : read(value);
}

function portOf(value: unknown, name: string): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535 ? value : reject(`${name} must be a port from 1 to 65535`);
}

export function isLoopback(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return name === 'localhost' || name === '::1' || /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(name);
}

function loopbackHost(value: unknown, name: string): string {
  const host = text(value, name);
  return isLoopback(host) ? host : reject(`${name} must be on loopback, since the connection is not encrypted; tunnel a remote one to 127.0.0.1`);
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const OWNED_HEADERS: ReadonlySet<string> = new Set(['host', 'connection', 'content-length', 'content-type', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'expect']);

export function requestHeaders(value: unknown): Readonly<Record<string, string>> {
  const fields = fieldsOf(value, 'headers');
  const names = Object.keys(fields);
  if (names.length > MAX_HEADERS) return reject(`headers has more than ${MAX_HEADERS} entries`);
  return Object.fromEntries(names.map((name) => {
    if (!HEADER_NAME.test(name) || name.length > 256) return reject('headers has a name that is not an HTTP token');
    if (OWNED_HEADERS.has(name.toLowerCase())) return reject(`headers must not set ${name}`);
    return [name, text(fields[name], `the ${name} header`)];
  }));
}

export function serverUrl(value: unknown): string {
  const given = text(value, 'url');
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    return reject('url is not a URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return reject('url must be https:, or http: on loopback');
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) return reject('url must be https:, since http: is allowed on loopback alone');
  if (url.username !== '' || url.password !== '') return reject('url must not carry a user name or password; send them in headers');
  if (url.hash !== '' || given.includes('#')) return reject('url must not have a fragment');
  return url.href;
}

function json(value: unknown, name: string, depth = 0): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : reject(`${name} has a number that JSON cannot carry`);
  if (depth >= MAX_JSON_DEPTH) return reject(`${name} is nested deeper than ${MAX_JSON_DEPTH} levels`);
  if (Array.isArray(value)) return value.map((entry) => json(entry, name, depth + 1));
  if (!isPlainObject(value)) return reject(`${name} must be JSON data`);
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  if (entries.some(([key]) => key === '__proto__')) return reject(`${name} must not have a __proto__ key`);
  return Object.fromEntries(entries.map(([key, entry]) => [key, json(entry, name, depth + 1)]));
}

function jsonObject(value: unknown, name: string): JsonObject {
  const copy = json(fieldsOf(value, name), name) as JsonObject;
  return Buffer.byteLength(JSON.stringify(copy)) <= MAX_JSON_BYTES ? copy : reject(`${name} is larger than ${MAX_JSON_BYTES} bytes`);
}

function metadataOf(value: unknown): Readonly<Record<string, string>> {
  const copy = jsonObject(value, 'metadata');
  return Object.values(copy).every((entry) => typeof entry === 'string') ? (copy as Readonly<Record<string, string>>) : reject('metadata must hold strings alone');
}

function onPlatform(value: unknown, platform: MobilePlatform): MobilePlatform {
  return value === platform ? platform : reject(`transport.platform must be '${platform}', the platform of the target`);
}

export function deviceTransport(value: unknown, platform: MobilePlatform): DeviceTransport {
  const fields = fieldsOf(value, 'transport');
  switch (fields['kind']) {
    case 'adb': {
      knownKeys(fields, ['kind', 'serial', 'adbHost', 'adbPort'], 'transport');
      if (platform !== 'android') return reject('transport.kind adb reaches Android devices alone');
      return obj({
        kind: 'adb' as const,
        serial: text(fields['serial'], 'transport.serial'),
        adbHost: optional(fields['adbHost'], (host) => loopbackHost(host, 'transport.adbHost')),
        adbPort: optional(fields['adbPort'], (port) => portOf(port, 'transport.adbPort')),
      });
    }
    case 'ios-xctest': {
      knownKeys(fields, ['kind', 'host', 'port', 'token', 'udid', 'http'], 'transport');
      if (platform !== 'ios') return reject('transport.kind ios-xctest reaches iOS devices alone');
      const http = fields['http'];
      if (http !== undefined && typeof http !== 'boolean') return reject('transport.http must be true or false');
      return obj({
        kind: 'ios-xctest' as const,
        host: loopbackHost(fields['host'], 'transport.host'),
        port: portOf(fields['port'], 'transport.port'),
        token: runnerToken(fields['token']),
        udid: optional(fields['udid'], (udid) => text(udid, 'transport.udid')),
        http,
      });
    }
    case 'webdriver':
      knownKeys(fields, ['kind', 'url', 'sessionId', 'headers', 'platform'], 'transport');
      return obj({
        kind: 'webdriver' as const,
        url: serverUrl(fields['url']),
        sessionId: sessionIdOf(fields['sessionId']),
        headers: optional(fields['headers'], requestHeaders),
        platform: onPlatform(fields['platform'], platform),
      });
    case 'custom':
      knownKeys(fields, ['kind', 'platform', 'data'], 'transport');
      return { kind: 'custom', platform: onPlatform(fields['platform'], platform), data: jsonObject(fields['data'], 'transport.data') };
    default:
      return reject("transport.kind must be 'adb', 'ios-xctest', 'webdriver', or 'custom'");
  }
}

export function slotBinding(value: unknown, platform: MobilePlatform): SlotBinding {
  const fields = fieldsOf(value, 'binding');
  const leaseId = optional(fields['leaseId'], (id) => text(id, 'id'));
  const transport = optional(fields['transport'], (given) => deviceTransport(given, platform));
  if (leaseId !== undefined && transport === undefined) return reject('transport is missing: it says how to reach the device');
  if (leaseId === undefined && transport !== undefined) return reject('id is missing from a device that has a transport');
  return obj({
    leaseId,
    transport,
    device: optional(fields['device'], (device) => text(device, 'device')),
    deviceId: optional(fields['deviceId'], (id) => text(id, 'deviceId')),
    installedApp: optional(fields['installedApp'], (app) => text(app, 'installedApp')),
    metadata: optional(fields['metadata'], metadataOf),
  });
}

const MIN_SECRET_LENGTH = 6;

function stringsIn(value: JsonValue): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(stringsIn) : [];
}

function secretsOf(transport: DeviceTransport): string[] {
  switch (transport.kind) {
    case 'adb':
      return [];
    case 'ios-xctest':
      return [transport.token];
    case 'webdriver': {
      const url = new URL(transport.url);
      const headers = Object.values(transport.headers ?? {}).flatMap((header) => [header, ...header.split(' ')]);
      return [url.href, url.href.replace(/\/$/, ''), url.search, ...url.searchParams.values(), transport.sessionId, encodeURIComponent(transport.sessionId), ...headers];
    }
    case 'custom':
      return stringsIn(transport.data);
  }
}

const SECRET_NAME = /access.?key|api.?key|token|secret|passw|passcode|credential|auth/i;

function urlSecrets(value: string): string[] {
  if (!URL.canParse(value)) return [];
  const { username, password, search, searchParams } = new URL(value);
  if (password === '' && search === '') return [];
  return [value, `${username}:${password}`, password, decodeURIComponent(password), search, ...searchParams.values()];
}

export function namedSecrets(data: JsonValue, secret = false): string[] {
  if (typeof data === 'string') return secret ? [data, encodeURIComponent(data)] : urlSecrets(data);
  if (typeof data === 'number') return secret ? [String(data)] : [];
  if (typeof data !== 'object' || data === null) return [];
  return Object.entries(data).flatMap(([name, value]) => namedSecrets(value, secret || SECRET_NAME.test(name)));
}

export function withoutSecrets(message: string, transport: DeviceTransport, others: readonly string[] = []): string {
  return [...secretsOf(transport), ...others]
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .toSorted((a, b) => b.length - a.length)
    .reduce((shown, secret) => shown.replaceAll(secret, '[redacted]'), message);
}
