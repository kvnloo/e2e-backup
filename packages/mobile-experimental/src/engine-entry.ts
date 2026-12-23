/**
 * `@e2e-dev/mobile-experimental/engine`: the `mobile()` factory and its types, without
 * `test`, so a program that drives a device with `@e2e-dev/core` never loads the
 * test runner. The main entry re-exports all of it beside `test`.
 */

export { mobile } from './engine.ts';
export type { MobileEngine, MobileExtension, MobileLaunchOptions } from './engine.ts';
/** The engine factory again, as the default export: what `e2e mcp` calls when `open_session` names this package as its `engine`. */
export { mobile as default } from './engine.ts';
export type { DevicePermission, LaunchPermissions, MobileAppOptions, MobileOptions, MobilePlatform } from './options.ts';
export type { DeviceTransport, JsonObject, JsonValue, WebDriverTransport } from './bindings.ts';
export type { DriverCall, DriverOperation, DriverSessionInfo, MobileDriverAdapter, MobileDriverOperations } from './driver.ts';
export type { BiometricSensor, DriverErrorCode, DriverFailure, Envelope, FoldPose, HardwareButton, PermissionState, RawNode, RawSnapshot, RemoteKey } from './wire.ts';
export type { DeviceConnectContext, DeviceLease, DeviceProvider, DeviceProviderStorage, DeviceReleaseContext, DeviceRequest, DeviceStorageContext } from './provider.ts';
export type { ProviderRecordContext, ProviderRecording, ProviderRecordingResult, ProviderRecordingStopContext } from './provider-recording.ts';
export type { InstallAppOptions, InstalledApp } from './surface.ts';
export type { ViewportSize } from '@e2e-dev/core/engine';
export type { DeviceOrientation, DeviceSession, ForegroundApp, MobileContextMembers, MobileMetadata } from './device.ts';
export type { MobileApp, MobileAppOpenOptions, MobileContext, MobileKeyboard, MobileNavigateOptions, MobileScreen, MobileScreenMembers } from './fixtures.ts';
export type { MobileHandle } from './handle.ts';
export type { MobileResource, SlotBinding } from './bindings.ts';
