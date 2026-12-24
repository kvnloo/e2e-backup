/**
 * `@e2e-dev/mobile-experimental/provider`: what a `DeviceProvider` package shares with the
 * engine. It reads an app's bundle id, and turns an Android UI hierarchy into
 * the snapshot a driver answers with.
 */

export { readIosBundleId } from './ios-bundle.ts';
export { parseAndroidUiHierarchy } from './webdriver/source.ts';
export type { AndroidHierarchyFacts, ScreenFacts } from './webdriver/source.ts';
export type * from './driver-types.ts';
export type { ViewportSize } from './wire.ts';
