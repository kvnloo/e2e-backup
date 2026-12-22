import type { DeviceBootOptions } from 'agent-device';
import { ConfigurationError, type LocatorActionKind, type PointerActionKind } from '@e2e-dev/core/engine';
import { DEVICE_ACTIONS, DEVICE_POINTER_ACTIONS } from './actions.ts';
import type { DeviceSelection } from './bindings.ts';
import type { AgentDeviceClient, LeasedPlatform, MobilePlatform } from './options.ts';
import type { RawCapture } from './surface.ts';
import { findVegaDevice, openVegaDevice, readVegaCapture, VEGA_ACTIONS, VEGA_POINTER_ACTIONS, VEGA_REFUSALS } from './vega.ts';

export interface ReadyDevice {
  readonly id: string;
  readonly device: string;
  readonly kind: string;
  readonly deviceOnlySession?: true;
}

export type Refusable = 'appPath' | 'launchArguments' | 'permissions' | 'links' | 'enter' | 'delete';

export interface PlatformTraits {
  readonly actions: readonly LocatorActionKind[];
  readonly pointerActions: readonly PointerActionKind[];
  readonly screenshots: boolean;
  readonly savesState: boolean;
  readonly noneBooted: string;
  readonly refusals: Readonly<Partial<Record<Refusable, string>>>;
  readonly identify: (client: AgentDeviceClient, selection: DeviceSelection) => Promise<ReadyDevice>;
  readonly ready: (client: AgentDeviceClient, selection: DeviceSelection) => Promise<ReadyDevice>;
  readonly readCapture: <Capture extends RawCapture>(raw: Capture, interactiveOnly: boolean) => Capture;
}

function bootDevice(client: AgentDeviceClient, selection: DeviceSelection): Promise<ReadyDevice> {
  const named = selection.device ?? selection.udid ?? selection.serial;
  const request: DeviceSelection & Pick<DeviceBootOptions, 'pick'> = named === undefined ? { ...selection, pick: 'newest' } : selection;
  return client.devices.boot(request);
}

const BOOTABLE: PlatformTraits = {
  actions: DEVICE_ACTIONS,
  pointerActions: DEVICE_POINTER_ACTIONS,
  screenshots: true,
  savesState: true,
  noneBooted: 'agent-device boots a shut-down one (iPhone over iPad over Apple TV on iOS, phone or tablet over TV on Android, then newest OS, then name)',
  refusals: {},
  identify: bootDevice,
  ready: bootDevice,
  readCapture: (raw) => raw,
};

export const PLATFORMS: Readonly<Record<MobilePlatform, PlatformTraits>> = {
  ios: BOOTABLE,
  android: BOOTABLE,
  vega: {
    actions: VEGA_ACTIONS,
    pointerActions: VEGA_POINTER_ACTIONS,
    screenshots: false,
    savesState: false,
    noneBooted: 'agent-device cannot start one',
    refusals: VEGA_REFUSALS,
    identify: findVegaDevice,
    ready: openVegaDevice,
    readCapture: readVegaCapture,
  },
};

export function leasedPlatform(platform: MobilePlatform): LeasedPlatform {
  if (platform !== 'vega') return platform;
  throw new ConfigurationError('INVALID_CONFIG', 'mobile: a device provider leases iOS and Android devices only; on Vega OS name a local device, or omit `device`');
}
