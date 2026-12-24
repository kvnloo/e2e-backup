import { mobile } from '../../src/index.ts';
import type { AndroidCoordinates, DeviceLease, DeviceProvider, DeviceRequest, DeviceSession, MobileOptions, MobileAppOpenOptions, OpenMobileDriver, RawSnapshot } from '../../src/index.ts';

({ app: { bundleId: 'Settings' }, platform: 'ios', device: 'iPhone 16' }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'android', device: ['Pixel_8', 'Pixel_9'] }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'ios', settle: 200, transition: 500, snapshot: 'interactive' }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'ios', settle: false, device: process.env['E2E_DEVICE'] }) satisfies MobileOptions;

const farm = {
  name: 'farm',
  acquire: async (request: DeviceRequest) => ({
    id: `${request.runId}-${request.slot}`,
    transport: { kind: 'webdriver', platform: request.platform, url: 'https://farm.example/wd/hub', sessionId: 's1', headers: { authorization: request.env['FARM_TOKEN'] ?? '' } },
    device: request.platform === 'ios' ? 'iPhone 16' : 'Pixel_8',
  }),
  release: async () => undefined,
} satisfies DeviceProvider;
({ app: { bundleId: 'Settings' }, platform: 'ios', device: farm }) satisfies MobileOptions;
({ id: 'lease-1', transport: { kind: 'adb', serial: 'emulator-5554' } }) satisfies DeviceLease;
({ id: 'lease-1', transport: { kind: 'ios-xctest', host: '127.0.0.1', port: 8100, token: 'secret' } }) satisfies DeviceLease;
({ id: 'lease-1', transport: { kind: 'custom', platform: 'ios', data: { session: 's1' } } }) satisfies DeviceLease;
// @ts-expect-error the target sets the coordinate unit, not the lease.
({ id: 'lease-1', transport: { kind: 'adb', serial: 'emulator-5554' }, coordinates: 'dp' }) satisfies DeviceLease;

// @ts-expect-error the platform is ios or android.
({ app: { bundleId: 'Settings' }, platform: 'web' }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'android', coordinates: 'px' }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'android', coordinates: process.env['E2E_COORDINATES'] === 'px' ? 'px' : undefined }) satisfies MobileOptions<'android'>;
// @ts-expect-error coordinates is Android only: iOS always uses points.
({ app: { bundleId: 'Settings' }, platform: 'ios', coordinates: 'px' }) satisfies MobileOptions<'ios'>;
// @ts-expect-error mobile() takes coordinates on Android only.
mobile({ app: { bundleId: 'Settings' }, platform: 'ios', coordinates: 'px' });
// @ts-expect-error the unit is dp or px.
({ app: { bundleId: 'Settings' }, platform: 'android', coordinates: 'pt' }) satisfies MobileOptions;
mobile({ app: { bundleId: 'Settings' }, platform: 'android', coordinates: 'dp' });
({ app: { bundleId: 'Settings' }, platform: 'ios', signingTeam: 'A1B2C3D4E5', bundlePrefix: 'com.example.e2e', allowProvisioningUpdates: true }) satisfies MobileOptions<'ios'>;
// @ts-expect-error only an iOS target signs a runner.
({ app: { bundleId: 'Settings' }, platform: 'android', signingTeam: 'A1B2C3D4E5' }) satisfies MobileOptions<'android'>;
// @ts-expect-error a runner that already runs has the token it was started with.
({ id: 'lease-1', transport: { kind: 'ios-xctest', host: '127.0.0.1', port: 8100 } }) satisfies DeviceLease;

function mobileFor<P extends 'ios' | 'android'>(platform: P) {
  return mobile({ app: { bundleId: 'Settings' }, platform });
}
mobileFor('ios');
interface FarmOptions extends MobileOptions {
  readonly farm: string;
}
({ app: { bundleId: 'Settings' }, platform: 'android', farm: 'eu' }) satisfies FarmOptions;
// @ts-expect-error the snapshot mode is full or interactive.
({ app: { bundleId: 'Settings' }, platform: 'ios', snapshot: 'all' }) satisfies MobileOptions;
// @ts-expect-error settle is milliseconds or false; true names no window.
({ app: { bundleId: 'Settings' }, platform: 'ios', settle: true }) satisfies MobileOptions;
// @ts-expect-error the transition budget is a number of milliseconds.
({ app: { bundleId: 'Settings' }, platform: 'ios', transition: '500ms' }) satisfies MobileOptions;
// @ts-expect-error a device is a name, a pool of names, or a provider; a lease is none of those.
({ app: { bundleId: 'Settings' }, platform: 'ios', device: { id: 'lease-1', transport: { kind: 'adb', serial: 'emulator-5554' } } }) satisfies MobileOptions;
// @ts-expect-error a provider releases what it leased.
({ name: 'farm', acquire: async () => ({ id: 'lease-1', transport: { kind: 'adb' as const, serial: 'emulator-5554' } }) }) satisfies DeviceProvider;
// @ts-expect-error a lease carries the id the provider gets back on release.
({ transport: { kind: 'adb', serial: 'emulator-5554' } }) satisfies DeviceLease;
// @ts-expect-error a lease says how to reach its device.
({ id: 'lease-1' }) satisfies DeviceLease;

({ restart: true, launchArguments: ['-reset', 'YES'] }) satisfies MobileAppOpenOptions;
({ restart: true, launchArguments: { AppleLanguages: ['fr'], AppleLocale: 'fr_FR', reset: true, retries: 3, token: process.env['TOKEN'] } }) satisfies MobileAppOpenOptions;
// @ts-expect-error an object value is flat: no nested object
({ launchArguments: { locale: { language: 'fr' } } }) satisfies MobileAppOpenOptions;
// @ts-expect-error a list value holds strings only
({ launchArguments: { languages: [1] } }) satisfies MobileAppOpenOptions;

const raw = {} as DeviceSession;
const call = { signal: new AbortController().signal, timeoutMs: 1_000 };
void raw.driver.setWifi(true, call);
raw.driver satisfies OpenMobileDriver;
raw.driver.session.unit satisfies AndroidCoordinates | 'pt';
void (raw.driver.snapshot({ interactiveOnly: false }, call) satisfies Promise<{ ok: true; value: RawSnapshot } | { ok: false }>);
// @ts-expect-error an operation takes its own parameters.
void raw.driver.setWifi('on', call);
// @ts-expect-error the driver has no such operation.
raw.driver.missingOperation();
