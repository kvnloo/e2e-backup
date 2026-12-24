import { EngineError } from '@e2e-dev/core/engine';
import { withoutSecrets, type DeviceTransport, type SlotBinding } from './bindings.ts';
import { isDriverAdapter, withEveryOperation, type DriverCall, type MobileDriver, type MobileDriverAdapter, type OpenMobileDriver } from './driver.ts';
import { answered, message, runCommand } from './errors.ts';
import { obj } from './objects.ts';
import type { MobileOptions } from './options.ts';
import { travelledLease, type DeviceLease, type DeviceProvider } from './provider.ts';
import { invalidState } from './support.ts';
import { attachWebDriver } from './webdriver/driver.ts';
import type { AndroidCoordinates, DeviceSessionConfig } from './wire.ts';

export interface DeviceAccess {
  readonly options: MobileOptions;
  readonly driver: MobileDriver;
  readonly provider: DeviceProvider | undefined;
}

const CLOSE_MS = 10_000;

export const OPEN_DEVICE_MS = 300_000;

export async function closeDevice(driver: Pick<MobileDriverAdapter, 'close'>): Promise<void> {
  const signal = AbortSignal.timeout(CLOSE_MS);
  await runCommand('close the device session', async () => answered(await driver.close({ timeoutMs: CLOSE_MS, signal })), signal);
}

export async function withDevice<T>(access: DeviceAccess, binding: SlotBinding, signal: AbortSignal, work: (driver: OpenMobileDriver, call: DriverCall) => Promise<T>): Promise<T> {
  const call = { signal, timeoutMs: OPEN_DEVICE_MS };
  const driver = await openDevice(access, binding, call);
  let result: T;
  try {
    result = await work(driver, call);
  } catch (cause) {
    await closeDevice(driver).catch(() => undefined);
    throw cause;
  }
  await closeDevice(driver);
  return result;
}

export async function openDevice({ options, driver, provider }: DeviceAccess, binding: SlotBinding, call: DriverCall): Promise<OpenMobileDriver> {
  const coordinates = options.platform === 'android' ? (options.coordinates ?? 'dp') : undefined;
  const opening = open();
  try {
    return withEveryOperation(await runCommand('open the device', () => opening, call.signal));
  } catch (cause) {
    if (call.signal.aborted) void opening.then(closeDevice).catch(() => undefined);
    throw cause;
  }

  async function open(): Promise<MobileDriverAdapter> {
    const lease = travelledLease(binding);
    if (lease === undefined) {
      if (binding.deviceId === undefined) throw invalidState('no device was chosen to open');
      const { platform, signingTeam, bundlePrefix, allowProvisioningUpdates } = options;
      return answered(await driver.openSession(obj({ platform, deviceId: binding.deviceId, coordinates, signingTeam, bundlePrefix, allowProvisioningUpdates }), call));
    }
    if (provider?.connect !== undefined) return connectProvider(provider, lease, options, coordinates, call.signal);
    return openTransport(driver, lease.transport, coordinates, call);
  }
}

async function openTransport(driver: MobileDriver, transport: DeviceTransport, coordinates: AndroidCoordinates | undefined, call: DriverCall): Promise<MobileDriverAdapter> {
  switch (transport.kind) {
    case 'adb': {
      const { serial, adbHost, adbPort } = transport;
      return answered(await driver.openSession(obj({ platform: 'android' as const, deviceId: serial, adbHost, adbPort, coordinates }), call));
    }
    case 'ios-xctest': {
      const { host, port, token, udid, http } = transport;
      const config: DeviceSessionConfig = {
        platform: 'ios',
        backend: 'ios-xctest',
        deviceId: udid ?? `${host}:${port}`,
        runner: obj({ host, port, token, http }),
      };
      return answered(await driver.openSession(config, call));
    }
    case 'webdriver':
      return attachWebDriver(transport, coordinates, call);
    case 'custom':
      throw new EngineError('ENGINE_FAILURE', 'the lease has a custom transport, but its device provider has no connect() to open it', { retryable: false });
  }
}

async function connectProvider(provider: DeviceProvider, lease: DeviceLease, options: MobileOptions, coordinates: AndroidCoordinates | undefined, signal: AbortSignal): Promise<MobileDriverAdapter> {
  const failure = (detail: string, cause?: unknown): EngineError =>
    new EngineError('ENGINE_FAILURE', `device provider "${provider.name}" ${detail} for lease ${lease.id}`, { retryable: false, ...(cause === undefined ? {} : { cause }) });
  let adapter: unknown;
  try {
    adapter = await provider.connect!(lease, obj({ platform: options.platform, coordinates, env: process.env, signal }));
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw failure(`could not connect: ${withoutSecrets(message(cause), lease.transport)}`);
  }
  if (!isDriverAdapter(adapter)) throw failure('returned a driver without a session, snapshot(), and close()');
  return adapter;
}
