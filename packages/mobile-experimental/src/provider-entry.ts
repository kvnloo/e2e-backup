/**
 * `@e2e-dev/mobile-experimental/provider`: what a `DeviceProvider` package shares with the
 * engine. It reads an app's bundle id, finds the packaged XCTest runner, and
 * turns an Android UI hierarchy into the snapshot a driver answers with.
 */

export { readIosBundleId } from './ios-bundle.ts';
export { resolveIosSimulatorRunner } from './ios-runner.ts';
export type { IosSimulatorRunner } from './ios-runner.ts';
export { parseAndroidUiHierarchy } from './webdriver/source.ts';
export type { AndroidHierarchyFacts, ScreenFacts } from './webdriver/source.ts';
export type { DriverCall, DriverOperation, DriverSessionInfo, MobileDriverAdapter, MobileDriverOperations } from './driver.ts';
export type { DriverErrorCode, DriverFailure, Envelope, RawNode, RawSnapshot } from './wire.ts';
