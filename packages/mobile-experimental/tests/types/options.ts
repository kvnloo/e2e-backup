import { mobile } from '../../src/index.ts';
import type { DeviceSession, MobileOptions, MobileAppOpenOptions, OpenMobileDriver } from '../../src/index.ts';
import type { RawSnapshot } from '../../src/wire.ts';

({ app: { bundleId: 'Settings' }, platform: 'ios', device: 'iPhone 16' }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'android', device: ['Pixel_8', 'Pixel_9'] }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'ios', settle: 200, transition: 500, snapshot: 'interactive' }) satisfies MobileOptions;
({ app: { bundleId: 'Settings' }, platform: 'ios', settle: false, device: process.env['E2E_DEVICE'] }) satisfies MobileOptions;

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
// @ts-expect-error a device is a name or a pool of names.
({ app: { bundleId: 'Settings' }, platform: 'ios', device: { name: 'farm' } }) satisfies MobileOptions;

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
raw.driver.session.unit satisfies 'dp' | 'px' | 'pt';
void (raw.driver.snapshot({ interactiveOnly: false }, call) satisfies Promise<{ ok: true; value: RawSnapshot } | { ok: false }>);
// @ts-expect-error an operation takes its own parameters.
void raw.driver.setWifi('on', call);
// @ts-expect-error the driver has no such operation.
raw.driver.missingOperation();
