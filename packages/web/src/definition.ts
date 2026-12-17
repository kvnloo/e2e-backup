/**
 * What every `web()` engine shares whichever browser drives it: app
 * validation, service resolution, Basic Auth redactions, replay profile,
 * provisioning, doctor checks, and the package version. Each engine adds only
 * how its workers start.
 */

import {
  canonicalDigest,
  ConfigurationError,
  defineEngine,
  isLoopbackHost,
  isSecret,
  rejectUnknownKeys,
  validateRedactionValue,
  type Engine,
} from '@e2e-dev/core/engine';
import { browserApp, type BrowserApp } from '@e2e-dev/dom';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebExtension } from './fixtures.ts';
import { contextSettings, isPlainObject, persistentMode, type WebAppBaseOptions, type WebLaunchOptions, type WebOptions } from './options.ts';
import type { WebResource } from './provider.ts';
import { validatePermissions } from './permissions.ts';
import { DEFAULT_VIEWPORT } from './support.ts';
import { ChromiumWorker } from './chromium/worker.ts';
import { doctorWeb, prepareWeb, WebWorker, type WebSettings } from './worker.ts';

/** App fields only a device target reads. */
const NATIVE_APP_KEYS = ['bundleId', 'appPath', 'launchArguments', 'linkBase'] as const;

/** The destination and permissions of a browser context. */
const WEB_APP_KEYS = ['url', 'service', 'basicAuth', 'permissions'] as const;

/** Validated `web({ app })` destination, credentials, and permissions. */
interface ValidatedWebApp extends WebAppBaseOptions {
  readonly destination: BrowserApp | string;
}

/** Resolved `web()` app handed to a Chromium or Playwright worker at start. */
export type ResolvedWebApp = BrowserApp & WebAppBaseOptions;

/** Both browser drivers use the same validated app, credentials and replay profile. */
export function defineWebEngine(settings: WebSettings, options: WebOptions): Engine<WebResource, 'web', WebExtension, WebLaunchOptions> {
  const { destination, basicAuth, permissions } = validateWebApp(options, settings);
  const fingerprint = (address: string, service?: string) =>
    canonicalDigest({ destination: address, service, permissions, username: basicAuth?.username });
  const Worker = settings.browserName === 'chromium' ? ChromiumWorker : WebWorker;
  return defineEngine({
    name: 'web',
    version: ownVersion(),
    platform: 'web',
    ...destinationFields(destination),
    appFingerprint: fingerprint(typeof destination === 'string' ? `service:${destination}` : destination.base.href),
    reportAppFingerprint({ projectRoot, services }) {
      if (typeof destination === 'string') {
        const url = new URL(serviceApp(destination, services).base.href);
        if (isLoopbackHost(url.hostname)) url.port = '';
        return fingerprint(url.href, destination);
      }
      if (destination.file) {
        const relative = path.relative(projectRoot, fileURLToPath(destination.base.href));
        if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
          return fingerprint(`file:${relative.split(path.sep).join('/')}`);
        }
      }
      return fingerprint(destination.base.href);
    },
    // Enumerable method: survives `{ ...web(...) }` object spread while JSON dumps omit functions.
    ...(basicAuth === undefined ? {} : { redactions: () => authRedactions(basicAuth) }),
    validateOverrides: (overrides) => { contextSettings(settings, overrides); },
    replayProfile: (overrides) => {
      const { viewport, locale, timezoneId } = contextSettings(settings, overrides);
      const defaultSize = viewport?.width === DEFAULT_VIEWPORT.width && viewport.height === DEFAULT_VIEWPORT.height;
      const defaultBrowser = settings.browserName === 'chromium' && !settings.touchscreen;
      if (defaultBrowser && defaultSize && locale === undefined && timezoneId === undefined) return undefined;
      return {
        browser: settings.browserName,
        viewport,
        locale,
        timezoneId,
        ...(settings.touchscreen ? { touchscreen: true } : {}),
      };
    },
    provision: (provisionOptions) => prepareWeb(settings, provisionOptions),
    doctor: (doctorOptions) => doctorWeb(settings, doctorOptions),
    start: async (startOptions) => {
      const app = typeof destination === 'string' ? serviceApp(destination, startOptions.services) : destination;
      return Worker.start(settings, startOptions, { ...app, basicAuth, permissions });
    },
  });
}

/** Snapshot credentials and parse a fixed URL before provisioning any browser. */
function validateWebApp(options: WebOptions, settings: WebSettings): ValidatedWebApp {
  const { app } = options;
  if (!isPlainObject(app)) throw new ConfigurationError('INVALID_CONFIG', 'web() needs app.url or app.service');
  for (const key of NATIVE_APP_KEYS) {
    if (Reflect.get(app, key) !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `declares app.${key}, which describes an installed device app; a web() target opens app.url`);
    }
  }
  rejectUnknownKeys('app', app, WEB_APP_KEYS);
  if ((app.url === undefined) === (app.service === undefined)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web() needs exactly one of app.url or app.service');
  }
  const { service, basicAuth, permissions } = app;
  if (service !== undefined && (typeof service !== 'string' || service.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.service must be a non-empty string');
  }
  const destination: BrowserApp | string = service ?? browserApp(app.url);
  const file = typeof destination !== 'string' && destination.file;
  if (file) validateFileApp(settings);
  let credentials: WebAppBaseOptions['basicAuth'];
  if (basicAuth !== undefined) {
    if (!isPlainObject(basicAuth)) throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth must contain a username and password');
    rejectUnknownKeys('app.basicAuth', basicAuth, ['username', 'password']);
    const { username, password } = basicAuth;
    if (typeof username !== 'string' || username.trim() === '' || username.includes(':')) {
      throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth.username must be a non-empty string without a colon');
    }
    if (isSecret(password)) {
      throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth.password takes a plain string, not secrets.get(...). Pass the string value directly (it is redacted automatically)');
    }
    validateRedactionValue(password, 'app.basicAuth.password');
    if (file) throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth requires an HTTP origin');
    credentials = { username, password };
  }
  if (settings.credentialOrigins !== undefined && settings.headers === undefined && basicAuth === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', "web({ credentialOrigins }) requires web({ headers }) or the app's basicAuth: it lists more origins that receive them");
  }
  const persistent = persistentMode(settings);
  if (persistent !== undefined && basicAuth !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `${persistent} uses a persistent context; app.basicAuth requires a newly created context`);
  }
  validatePermissions(settings.browserName, permissions);
  return { destination, basicAuth: credentials, permissions: structuredClone(permissions) };
}

/** Cover both spellings of the HTTP Basic token, including the one without padding. */
function authRedactions({ username, password }: NonNullable<WebAppBaseOptions['basicAuth']>) {
  const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return [{ name: 'basicAuth.password', values: [password, encoded, encoded.replace(/=+$/, '')] }];
}

/** Resolve the service URL when the worker starts. */
function serviceApp(name: string, services: Readonly<Record<string, unknown>> | undefined): BrowserApp {
  const service = services && Object.hasOwn(services, name) ? services[name] : undefined;
  const url = isPlainObject(service) && 'url' in service ? service.url : undefined;
  if (typeof url !== 'string' || url.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', `web() needs service "${name}" to return an object with a non-empty string url`);
  }
  let app: BrowserApp;
  try {
    app = browserApp(url);
  } catch (cause) {
    if (!(cause instanceof ConfigurationError)) throw cause;
    throw new ConfigurationError('INVALID_CONFIG', `service "${name}" returned an invalid url. ${cause.message}`);
  }
  if (app.file) throw new ConfigurationError('INVALID_CONFIG', `service "${name}" must return an HTTP(S) url. A file URL cannot identify a running service`);
  return app;
}

/**
 * A file app is read by the browser, off the disk of the machine it runs on,
 * and the harness checks every file navigation against its own disk. So the
 * browser has to be one this engine launches here: a provider's runs
 * elsewhere, and `connect` attaches to one that may. A file has no origin
 * either, and `headers` always go to the app's.
 */
function validateFileApp(settings: WebSettings): void {
  const where = 'opens a file app.url';
  if (settings.provider !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where}, which browser provider "${settings.provider.name}" cannot read: its browsers run on another machine; serve the app over http(s), or launch the browser locally`,
    );
  }
  if (settings.connect !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where}, and web({ connect }) attaches to a browser that may run on another machine, with another disk; serve the app over http(s), or let the engine launch the browser`,
    );
  }
  if (settings.headers !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where}, and web({ headers }) always goes to the app's origin, which a file does not have; remove the option, or serve the app over http(s)`,
    );
  }
}

/**
 * The engine's service name and app identity for a destination: a service
 * names both, a served URL keys on its origin and base path, and a file app
 * has no stable identity.
 */
function destinationFields(destination: BrowserApp | string): { service?: string; appIdentity?: string } {
  if (typeof destination === 'string') return { service: destination, appIdentity: `service:${destination}` };
  if (destination.file) return {};
  return { appIdentity: destination.base.origin + destination.base.basePath };
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
