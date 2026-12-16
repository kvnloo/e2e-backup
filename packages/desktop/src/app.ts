import { ConfigurationError, rejectUnknownKeys } from '@e2e-dev/core/engine';
import { appleUserDefaults, checkLaunchArguments, isArgumentList, type ResolvedLaunchArguments } from './launch-arguments.ts';
import type { DesktopAppOptions, DesktopPlatform } from './options.ts';

export interface DesktopApp {
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly launchArguments?: ResolvedLaunchArguments;
  readonly openFiles?: readonly string[];
}

export type NamedDesktopApp = DesktopApp & ({ readonly bundleId: string } | { readonly bundleId?: undefined; readonly appPath: string });

export function validateDesktopApp(app: DesktopAppOptions, platform: DesktopPlatform): NamedDesktopApp {
  if (typeof app !== 'object' || app === null || Array.isArray(app)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "desktop() needs app.bundleId or app.appPath in its options, such as desktop({ app: { bundleId: 'com.example.app' } }). If app is set in the target, move it into desktop().",
    );
  }
  if ('url' in app && app.url !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.url is declared, but a desktop() target drives an installed app; name it with app.bundleId or app.appPath');
  }
  if ('linkBase' in app && app.linkBase !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.linkBase is declared, but a desktop() target opens no links; app.open() launches the app');
  }
  if ('permissions' in app && app.permissions !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.permissions is declared, which a desktop() target cannot set');
  }
  for (const [appKey, targetKey] of Object.entries({ identity: 'appIdentity', appIdentity: 'appIdentity', environment: 'environment' })) {
    if (Object.hasOwn(app, appKey)) {
      throw new ConfigurationError('INVALID_CONFIG', `app.${appKey} belongs on the target: { engine: desktop({ app }), ${targetKey} }`);
    }
  }
  if (Object.hasOwn(app, 'command')) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'app.command belongs in services: add services: { frontend: server({ executable, args, host, port }) } to the config, with server imported from e2e and the host and port from app.readyUrl.',
    );
  }
  if (Object.hasOwn(app, 'readyUrl')) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.readyUrl belongs in services: use its path as readyPath in server({ executable, args, host, port, readyPath }). If the runner does not start the app's server, remove app.readyUrl.",
    );
  }
  rejectUnknownKeys('app', app, ['bundleId', 'appPath', 'launchArguments', 'openFiles']);
  const bundleId = nonEmpty(app.bundleId, 'app.bundleId');
  const appPath = nonEmpty(app.appPath, 'app.appPath');
  const launchArguments = checkLaunchArguments('app.launchArguments', app.launchArguments);
  const openFiles = checkOpenFiles('app.openFiles', app.openFiles);
  if (appPath !== undefined && !/\.app[/\\]?$/.test(appPath) && !/\.exe$/i.test(appPath)) {
    throw new ConfigurationError('INVALID_CONFIG', `app.appPath must name a macOS .app bundle or a Windows .exe, got ${JSON.stringify(appPath)}`);
  }
  if (platform === 'windows' && launchArguments !== undefined && !Array.isArray(launchArguments)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.launchArguments is an object, which only a macOS app reads, as user defaults; a Windows desktop() target takes a list of command-line arguments, such as ['--profile', 'test']",
    );
  }
  const settings = {
    ...(launchArguments === undefined ? {} : { launchArguments }),
    ...(openFiles === undefined ? {} : { openFiles }),
  };
  if (bundleId !== undefined) return { bundleId, ...(appPath === undefined ? {} : { appPath }), ...settings };
  if (appPath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "a desktop() target needs app.bundleId or app.appPath: it launches an installed app, such as app: { bundleId: 'com.example.app' } or app: { appPath: 'build/Example.app' }",
    );
  }
  return { appPath, ...settings };
}

function checkOpenFiles(label: string, declared: unknown): readonly string[] | undefined {
  if (declared === undefined) return undefined;
  if (!Array.isArray(declared)) {
    const got = declared === null ? 'null' : `a ${typeof declared}`;
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be an array of file paths, got ${got}`);
  }
  const files: string[] = [];
  for (const [index, entry] of declared.entries()) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new ConfigurationError('INVALID_CONFIG', `${label} item ${index} must be a non-empty file path`);
    }
    if (entry.includes('\u0000')) {
      throw new ConfigurationError('INVALID_CONFIG', `${label} item ${index} holds a NUL character`);
    }
    files.push(entry);
  }
  return files;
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
