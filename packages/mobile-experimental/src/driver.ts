import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import type * as native from './native.ts';
import type { DeviceInfo, DeviceList, DeviceSessionConfig, DoctorReport, DriverErrorCode, DriverFailure, Envelope, Platform, SessionInfo } from './wire.ts';

export type NativeMobileDriver = typeof native;

/** What every driver call carries: when to give up, and the signal that stops it. */
export interface DriverCall {
  /** The call answers `TIMEOUT` after this long. */
  readonly timeoutMs: number;
  /** Stops the call: it sends no input from then on, though what it sent stays sent. */
  readonly signal: AbortSignal;
}

const OPERATIONS = [
  'openApp',
  'closeApp',
  'installApp',
  'uninstallApp',
  'listApps',
  'clearAppData',
  'foregroundApp',
  'snapshot',
  'screenshot',
  'settle',
  'tap',
  'multiTap',
  'longPress',
  'hover',
  'swipe',
  'drag',
  'fill',
  'typeText',
  'pressKey',
  'dismissKeyboard',
  'back',
  'home',
  'pressButton',
  'pressRemote',
  'alert',
  'shake',
  'lock',
  'unlock',
  'isLocked',
  'setPermission',
  'setLocation',
  'clearLocation',
  'setAppearance',
  'setLocale',
  'setOrientation',
  'setWifi',
  'setAirplaneMode',
  'fold',
  'biometric',
  'enrollBiometric',
  'clearKeychain',
  'readClipboard',
  'writeClipboard',
  'startVideo',
  'stopVideo',
] as const satisfies readonly (keyof NativeMobileDriver)[];

export type DriverOperation = (typeof OPERATIONS)[number];

type OnSession<Operation> = Operation extends (sessionId: string, ...rest: [...infer Params, native.CallOptions]) => infer Answer
  ? (...rest: [...Params, call: DriverCall]) => Answer
  : never;

/**
 * Every operation on an open device, as the native driver has it. A call
 * never rejects: it answers `{ ok: true, value }`, or `{ ok: false, error }`,
 * where `error.delivered` says that input may have reached the device. The
 * engine never sends such a call again.
 */
export type MobileDriverOperations = { readonly [Name in DriverOperation]: OnSession<NativeMobileDriver[Name]> };

/** The device an adapter drives, and the unit it measures in. */
export interface DriverSessionInfo extends Pick<SessionInfo, 'sessionId' | 'unit' | 'scale'> {
  readonly device: Omit<DeviceInfo, 'backend'>;
}

/**
 * One open device. The native driver, the WebDriver driver, and a provider's
 * own `connect()` all answer with one. An operation it leaves out is refused
 * as `UNSUPPORTED_CAPABILITY`. `close` ends this connection alone: the device
 * and its app stay as they are.
 */
export interface MobileDriverAdapter extends Partial<Omit<MobileDriverOperations, 'snapshot'>>, Pick<MobileDriverOperations, 'snapshot'> {
  readonly session: DriverSessionInfo;
  close(call: DriverCall): Promise<Envelope<null>>;
}

export type OpenMobileDriver = MobileDriverOperations & Pick<MobileDriverAdapter, 'session' | 'close'>;

export interface MobileDriver {
  listDevices(platform: Platform, call: DriverCall): Promise<Envelope<DeviceList>>;
  bootDevice(platform: Platform, deviceId: string, call: DriverCall): Promise<Envelope<DeviceInfo>>;
  doctor(platform: Platform, deviceId: string | null, call: DriverCall): Promise<Envelope<DoctorReport>>;
  openSession(config: DeviceSessionConfig, call: DriverCall): Promise<Envelope<MobileDriverAdapter>>;
}

const NATIVE_PLATFORMS: Readonly<Record<string, string>> = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'linux-x64-gnu',
  'win32-x64': 'win32-x64',
};

const ownRequire = createRequire(import.meta.url);

export function loadNativeDriver(): NativeMobileDriver {
  const platform = NATIVE_PLATFORMS[`${process.platform}-${process.arch}`];
  if (platform === undefined) {
    throw new EngineError('UNSUPPORTED_CAPABILITY', `@e2e-dev/mobile-experimental has no native driver for ${process.platform} on ${process.arch}`, { retryable: false });
  }
  const packageName = `@e2e-dev/mobile-experimental-${platform}`;
  const failures: string[] = [];
  for (const specifier of [path.join(import.meta.dirname, '..', `mobile-experimental.${platform}.node`), packageName]) {
    try {
      return ownRequire(specifier) as NativeMobileDriver;
    } catch (cause) {
      failures.push(`${specifier}: ${(cause as Error).message.split('\n')[0] ?? ''}`);
    }
  }
  throw new EngineError('ENGINE_FAILURE', `the mobile engine's native driver could not be loaded; install ${packageName} beside @e2e-dev/mobile-experimental (${failures.join('; ')})`, { retryable: false });
}

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

function wireTimeout(timeoutMs: number): number {
  return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(timeoutMs)));
}

export function refused(code: DriverErrorCode, message: string): { readonly ok: false; readonly error: DriverFailure } {
  return { ok: false, error: { code, message, delivered: false, retryable: false } };
}

const CLOSE_LATE_SESSION_MS = 10_000;

export function nativeDriver(load: () => NativeMobileDriver = loadNativeDriver): MobileDriver {
  let loaded: NativeMobileDriver | undefined;
  const addon = (): NativeMobileDriver => (loaded ??= load());

  async function cancellable<T>(sessionId: string | null, { signal, timeoutMs }: DriverCall, start: (options: native.CallOptions) => Promise<Envelope<T>>): Promise<Envelope<T>> {
    if (signal.aborted) return refused('CANCELLED', 'the call was cancelled before it was sent');
    const requestId = randomUUID();
    const cancel = (): void => {
      addon().cancel(sessionId, requestId);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await start({ requestId, timeoutMs: wireTimeout(timeoutMs) });
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  function adapter(session: SessionInfo): MobileDriverAdapter {
    const { sessionId } = session;
    const operations: Record<string, unknown> = Object.fromEntries(OPERATIONS.map((name) => {
      const operation = addon()[name] as (sessionId: string, ...rest: unknown[]) => Promise<Envelope<unknown>>;
      return [name, (...rest: unknown[]) => cancellable(sessionId, rest.at(-1) as DriverCall, (options) => operation(sessionId, ...rest.slice(0, -1), options))];
    }));
    return { ...(operations as MobileDriverOperations), session, close: (call) => cancellable(null, call, (options) => addon().closeSession(sessionId, options)) };
  }

  return {
    listDevices: (platform, call) => cancellable(null, call, (options) => addon().listDevices(platform, options)),
    bootDevice: (platform, deviceId, call) => cancellable(null, call, (options) => addon().bootDevice(platform, deviceId, options)),
    doctor: (platform, deviceId, call) => cancellable(null, call, (options) => addon().doctor(platform, deviceId, options)),
    openSession: async (config, call) => {
      const opened = await cancellable(null, call, (options) => addon().openSession(config, options));
      if (!opened.ok) return opened;
      if (!call.signal.aborted) return { ok: true, value: adapter(opened.value) };
      await addon().closeSession(opened.value.sessionId, { timeoutMs: CLOSE_LATE_SESSION_MS });
      return refused('CANCELLED', 'the call was cancelled while the session opened');
    },
  };
}

export function isDriverAdapter(value: unknown): value is MobileDriverAdapter {
  if (typeof value !== 'object' || value === null) return false;
  const { session, snapshot, close } = value as Partial<Record<keyof MobileDriverAdapter, unknown>>;
  return typeof session === 'object' && session !== null && typeof snapshot === 'function' && typeof close === 'function';
}

export function withEveryOperation(adapter: MobileDriverAdapter): OpenMobileDriver {
  const operations: Record<string, unknown> = Object.fromEntries(OPERATIONS.map((name) => {
    const operation = adapter[name] as ((...args: unknown[]) => unknown) | undefined;
    return [name, operation?.bind(adapter) ?? (async () => refused('UNSUPPORTED_CAPABILITY', `this device does not support ${name}`))];
  }));
  return { ...(operations as MobileDriverOperations), session: adapter.session, close: (call) => adapter.close(call) };
}
