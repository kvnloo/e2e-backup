import { ConfigurationError, rejectUnknownKeys } from '@e2e-dev/core/engine';
import { appleUserDefaults, checkLaunchArguments, isArgumentList, type ResolvedLaunchArguments } from './launch-arguments.ts';
import type { DesktopAppOptions, DesktopPlatform } from './options.ts';

export interface DesktopApp {
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly launchArguments?: ResolvedLaunchArguments;
}

export function validateDesktopApp(app: DesktopAppOptions, platform: DesktopPlatform): DesktopApp {
  if (typeof app !== 'object' || app === null || Array.isArray(app)) throw new ConfigurationError('INVALID_CONFIG', 'desktop() needs app.bundleId or app.appPath');
  if ('url' in app && app.url !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.url is declared, but a desktop() target drives an installed app; name it with app.bundleId or app.appPath');
  }
  if ('linkBase' in app && app.linkBase !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.linkBase is declared, but a desktop() target opens no links; app.open() launches the app');
  }
  if ('permissions' in app && app.permissions !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.permissions is declared, which a desktop() target cannot set');
  }
  const targetKey = ['identity', 'environment'].find((key) => Object.hasOwn(app, key));
  if (targetKey !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `app.${targetKey} belongs on the target: { engine: desktop({ app }), ${targetKey} }`);
  }
  rejectUnknownKeys('app', app, ['bundleId', 'appPath', 'launchArguments']);
  const bundleId = nonEmpty(app.bundleId, 'app.bundleId');
  const appPath = nonEmpty(app.appPath, 'app.appPath');
  const launchArguments = checkLaunchArguments('app.launchArguments', app.launchArguments);
  if (bundleId === undefined && appPath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "a desktop() target needs app.bundleId or app.appPath: it launches an installed app, such as app: { bundleId: 'com.example.app' } or app: { appPath: 'build/Example.app' }",
    );
  }
  if (appPath !== undefined && !/\.app[/\\]?$/.test(appPath) && !/\.exe$/i.test(appPath)) {
    throw new ConfigurationError('INVALID_CONFIG', `app.appPath must name a macOS .app bundle or a Windows .exe, got ${JSON.stringify(appPath)}`);
  }
  if (platform === 'windows' && launchArguments !== undefined && !Array.isArray(launchArguments)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.launchArguments is an object, which only a macOS app reads, as user defaults; a Windows desktop() target takes a list of command-line arguments, such as ['--profile', 'test']",
    );
  }
  return {
    ...(bundleId === undefined ? {} : { bundleId }),
    ...(appPath === undefined ? {} : { appPath }),
    ...(launchArguments === undefined ? {} : { launchArguments }),
  };
}

function nonEmpty(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new ConfigurationError('INVALID_CONFIG', `${label} must be a non-empty string`);
  return value;
}

export function launchArgumentList(app: Pick<DesktopApp, 'launchArguments'>, platform: DesktopPlatform): readonly string[] {
  const { launchArguments } = app;
  if (launchArguments === undefined) return [];
  if (isArgumentList(launchArguments)) return launchArguments;
  if (platform !== 'macos') throw new ConfigurationError('INVALID_CONFIG', 'app.launchArguments is an object, which only a macOS app reads; a Windows desktop() target takes a list of command-line arguments');
  return appleUserDefaults(launchArguments);
}
