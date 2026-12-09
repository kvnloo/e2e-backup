/**
 * The app a desktop target declares: checked at config load by `validate`,
 * and read back from `EngineApp.declared` when a worker starts.
 */

import { appleUserDefaults, checkLaunchArguments, ConfigurationError, type EngineAppDeclaration, type EngineValidateOptions, type EngineValidateResult, type ResolvedLaunchArguments } from '@e2e-dev/core/engine';

/** What the engine reads of a target's `app`. */
export interface DesktopApp {
  /** An installed app: a bundle id or an app name on macOS, an executable's name on Windows. */
  readonly bundleId?: string;
  /** A built `.app` bundle or `.exe`, relative to the project root. */
  readonly appPath?: string;
  readonly launchArguments?: ResolvedLaunchArguments;
}

/**
 * A desktop target launches an app: `bundleId` names an installed one, or
 * `appPath` names a built `.app` bundle or `.exe`. Either extension passes
 * here, since a config loads on any OS; `start` refuses the other OS's. The
 * identity that binds saved sessions is the bundle id, else the build path.
 */
export function validateDesktopApp(app: EngineAppDeclaration, { fileApp }: EngineValidateOptions): EngineValidateResult {
  if (fileApp === true) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.url names a file, but a desktop() target drives an installed app; name it with app.bundleId or app.appPath');
  }
  if (app.url !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.url is declared, but a desktop() target drives an installed app; name it with app.bundleId or app.appPath');
  }
  const { bundleId, appPath } = desktopApp(app);
  if (bundleId === undefined && appPath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "a desktop() target needs app.bundleId or app.appPath: it launches an installed app, such as app: { bundleId: 'com.example.app' } or app: { appPath: 'build/Example.app' }",
    );
  }
  if (appPath !== undefined && !/\.app[/\\]?$/.test(appPath) && !/\.exe$/i.test(appPath)) {
    throw new ConfigurationError('INVALID_CONFIG', `app.appPath must name a macOS .app bundle or a Windows .exe, got ${JSON.stringify(appPath)}`);
  }
  if (app.permissions !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.permissions is declared, which a desktop() target cannot set');
  }
  const identity = bundleId ?? appPath;
  return identity === undefined ? {} : { appIdentity: identity };
}

/** The desktop fields of a declaration, each checked for its shape; `INVALID_CONFIG` for one of the wrong type. */
export function desktopApp(declared: EngineAppDeclaration): DesktopApp {
  const bundleId = nonEmpty(declared.bundleId, 'app.bundleId');
  const appPath = nonEmpty(declared.appPath, 'app.appPath');
  const launchArguments = checkLaunchArguments('app.launchArguments', declared.launchArguments);
  return {
    ...(bundleId === undefined ? {} : { bundleId }),
    ...(appPath === undefined ? {} : { appPath }),
    ...(launchArguments === undefined ? {} : { launchArguments }),
  };
}

function nonEmpty(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') throw new ConfigurationError('INVALID_CONFIG', `${label} must be a non-empty string`);
  return value;
}

/** The target's launch arguments as process arguments; an object is spelled as user defaults, as `NSUserDefaults` reads them. */
export function launchArgumentList(app: Pick<DesktopApp, 'launchArguments'>): readonly string[] {
  return app.launchArguments === undefined ? [] : appleUserDefaults(app.launchArguments);
}
