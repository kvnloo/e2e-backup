/**
 * The app a `mobile()` target declares, read off the declaration core hands
 * the engine (`EngineApp.declared`), and the check `validate` runs on it at
 * config load: an installed app by `bundleId`, or a build by `appPath`.
 */

import path from 'node:path';
import { checkLaunchArguments, ConfigurationError, type EngineAppDeclaration, type ResolvedLaunchArguments } from '@e2e-dev/core/engine';
import { assertLaunchArgumentsFor } from './launch-arguments.ts';
import { isLink } from './links.ts';
import type { LaunchPermissions, MobilePlatform } from './options.ts';
import { assertPermissions } from './permissions.ts';

/** The fields of a target's `app` this engine reads, as declared. */
export interface MobileApp {
  /** The bundle id, package, or display name `app.open()` launches. */
  readonly bundleId?: string | undefined;
  /** The build the suite installs with `device.installApp()`, relative to the project root. */
  readonly appPath?: string | undefined;
  /** Arguments a relaunch of the pinned app hands it. */
  readonly launchArguments?: ResolvedLaunchArguments | undefined;
  /** Permissions the pinned app holds before a relaunch. */
  readonly permissions?: LaunchPermissions | undefined;
}

/** What reaching this machine from the device will take once a device target can open a URL. */
const LOOPBACK_NOTES: Readonly<Record<MobilePlatform, string>> = {
  ios: "a simulator shares this machine's loopback, and a hosted device cannot reach it at all",
  android: "127.0.0.1 on an Android emulator is the emulator itself (this machine is 10.0.2.2), and a hosted device cannot reach this machine's loopback at all",
};

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * The declaration as this engine reads it. Core checked every field's shape
 * before `validate`, so a field of the wrong type reads as absent here.
 */
export function mobileApp(declared: EngineAppDeclaration): MobileApp {
  const { permissions } = declared;
  return {
    bundleId: optionalString(declared['bundleId']),
    appPath: optionalString(declared['appPath']),
    launchArguments: checkLaunchArguments('app.launchArguments', declared['launchArguments']),
    permissions: permissions === 'all' || (typeof permissions === 'object' && permissions !== null) ? (permissions as LaunchPermissions) : undefined,
  };
}

/**
 * A device target launches an installed app or a build: one of `bundleId`
 * and `appPath` is required. A URL (a website in the device's browser) is
 * not supported yet, a `file:` URL never is, and a link in `bundleId` is a
 * mistake: a test opens one with `device.openLink`. Returns the identity a
 * saved session binds to: the bundle id, else the build path as declared.
 */
export function validateApp(declared: EngineAppDeclaration, fileApp: boolean, platform: MobilePlatform): { readonly appIdentity: string } {
  if (fileApp) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.url names a file on this machine, and a mobile() target drives an installed app, not a local file; test the app with app.bundleId or app.appPath",
    );
  }
  if (declared.url !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `app.url is declared, but a mobile() target cannot open a website in the device's browser yet; test the installed app with app.bundleId or app.appPath. When it lands, note that ${LOOPBACK_NOTES[platform]}`,
    );
  }
  const app = mobileApp(declared);
  if (app.bundleId === undefined && app.appPath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "mobile() needs app.bundleId or app.appPath: it launches an installed app, such as app: { bundleId: 'com.example.app' }",
    );
  }
  if (app.bundleId !== undefined && isLink(app.bundleId)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'app.bundleId names an app by bundle id, package, or display name, not a link; a test opens a deep link or web link with device.openLink',
    );
  }
  assertLaunchArgumentsFor(platform, 'app.launchArguments', app.launchArguments);
  if (app.permissions !== undefined) assertPermissions('app.permissions', app.permissions, 'INVALID_CONFIG');
  // The declared build path, relative and with `/`, names the same app on every machine and OS.
  return { appIdentity: app.bundleId ?? path.posix.normalize(app.appPath!.split(path.sep).join('/')) };
}
