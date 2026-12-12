/**
 * The app of one session: its lifecycle (`open`, `close`, storage,
 * screenshots, recordings) as steps, and the `app` object a context and the
 * test's `app` fixture hold.
 */

import path from 'node:path';
import { FIRST_SCREEN } from '../engine/contract.ts';
import { ConfigurationError, errorMessage, InfrastructureError, TestError } from '../internal/errors.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { Deadline, stepTimeout } from '../internal/time.ts';
import { baseUrlOf } from '../internal/urls.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import { launchesPinnedApp } from '../config/targets.ts';
import type { ResolvedTarget } from '../config/resolve.ts';
import type { ActionOptions, App, AppOpenOptions, AppScreenshotOptions, CommandConfig, DeprecatedAppMembers, NavigateOptions, RecordedVideo, RecordingOptions, TestApp } from '../types.ts';
import { captureAppScreenshot, describeAppScreenshot, parseAppScreenshotCall } from './app-screenshot.ts';
import type { AttemptEnvironment } from './fixtures.ts';
import { sessionRecordings } from './recordings.ts';
import { adoptSecrets, sessionLedger } from './secrecy.ts';
import { rememberStorage, restorableStorage } from './storage-blob.ts';

/**
 * The app lifecycle of one session, over the screen `engine` names: each
 * call a step under the API name its caller gives, so `app`, the deprecated
 * members of the test's `app`, `screen`, and `context` share one
 * implementation.
 */
export interface AppLifecycle {
  readonly baseUrl: string | undefined;
  /** Whether `open()` opens something: the app URL, or a pinned app to launch. */
  opens(): boolean;
  /** Records an open the engine's own `appOpen` did. */
  opened(): void;
  /** `app.open()` where the engine has no open of its own: the first screen at the app's URL, else the pinned app launched fresh. */
  open(api: string, options: { readonly restart: boolean; readonly timeout: number | undefined }): Promise<void>;
  /** Opens `url` as written on the first screen, as the engine's `navigate` resolves it: the deprecated `app.open(path)`. */
  openPath(api: string, url: string, options?: NavigateOptions): Promise<void>;
  /** `app.close()`: the engine's `closeApp`; `timeout` replaces the lifecycle timeout. */
  close(api: string, timeout: number | undefined): Promise<void>;
  /** Closes the app when it runs and clears persisted storage; the app stays closed. */
  clear(api: string): Promise<void>;
  back(api: string, options?: ActionOptions): Promise<void>;
  screenshot(api: string, labelOrOptions?: string | AppScreenshotOptions, options?: AppScreenshotOptions): Promise<string>;
  startRecording(api: string, options?: RecordingOptions): Promise<void>;
  stopRecording(api: string): Promise<readonly [RecordedVideo, ...RecordedVideo[]]>;
  /** Reads the persisted storage as one opaque blob. */
  readStorage(api: string): Promise<Blob>;
  /** Closes the app when it runs and replaces the persisted storage with a blob `readStorage` read; the app stays closed. */
  writeStorage(api: string, storage: unknown): Promise<void>;
}

/**
 * Network-level failures a browser or device reports when nothing is
 * listening where the app should be. Anything else that fails a navigation
 * (a certificate, a 500, a crash mid-load) stays an engine failure.
 */
const NOTHING_LISTENING =
  /ERR_CONNECTION_REFUSED|ECONNREFUSED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|ERR_ADDRESS_UNREACHABLE|EHOSTUNREACH|ERR_CONNECTION_TIMED_OUT|ETIMEDOUT/;

/**
 * Adds a recovery hint to navigation connection errors using the target's
 * command configuration. A `reuseExisting` command may have attached to a
 * process the runner did not start, whose output `app.command.log` never
 * holds, so its hint does not promise that output.
 */
function unreachableApp(cause: unknown, url: string, command: CommandConfig | undefined): InfrastructureError | undefined {
  const match = NOTHING_LISTENING.exec(errorMessage(cause));
  if (match === null) return undefined;
  const hint =
    command === undefined
      ? "start the app there, point the target's app.url at where it runs, or give the target an app.command so the runner starts it"
      : command.reuseExisting === true
        ? "check that the process serving the target's app.url still runs. With reuseExisting the runner may use a process it did not start, and app.command.log captures only a command the runner started"
        : "check the target's app.command output and app.url. Set app.command.log if output is not captured";
  return new InfrastructureError(
    'APP_UNREACHABLE',
    `nothing answered at ${url} (${match[0]}); ${hint}`,
    { cause },
  );
}

/** What an open of `url` on `target` that failed with `cause` throws: a refused connection as the app being down, at the URL resolved against the app's for display; else `cause`. */
export function failedOpen(target: Pick<ResolvedTarget, 'app'>, url: string, cause: unknown): unknown {
  const { base } = target.app;
  if (base === undefined && !/^https?:\/\//i.test(url)) return cause;
  const shown = base !== undefined && URL.canParse(url, base.href) ? new URL(url, base.href).href : url;
  return unreachableApp(cause, shown, target.app.command) ?? cause;
}

/** What the app lifecycle of a session is built from. */
export type LifecycleEnvironment = Pick<AttemptEnvironment, 'config' | 'steps' | 'target' | 'session' | 'artifacts'>;

/** Builds the app lifecycle of `environment`'s session over the screen `engine` names. */
export function appLifecycle(environment: LifecycleEnvironment, engine: LocatorEngine): AppLifecycle {
  const { config, steps, target } = environment;
  const recordings = sessionRecordings(environment.session, target.name);
  /** What bounds an open or a close: the default a program set, else the test's timeout. */
  const lifecycleMs = (): number => engine.lifecycleTimeout ?? config.timeout;
  const navigates = (): boolean => engine.session.verbs.has('navigate');

  /**
   * Opens `url` as written through the engine's `navigate`, which resolves
   * it and enforces its scheme policy; a refused connection is reported as
   * the app being down, at the URL resolved against the app's for display.
   */
  const openAt = async (url: string, timeoutMs: number): Promise<void> => {
    try {
      await engine.session.app.open(url, engine.operation(timeoutMs));
    } catch (cause) {
      throw failedOpen(target, url, cause);
    }
  };

  /**
   * Launches the pinned app fresh through the engine's `restart`, on a
   * target with no URL. An engine without `restart` is refused here; one
   * with it reports its own reason it cannot launch, such as a build not
   * installed yet.
   */
  const relaunchPinnedApp = async (api: string, timeoutMs: number): Promise<void> => {
    const restart = engine.session.app.restart;
    if (restart === undefined) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `${api}() has nothing to open on target "${target.name}": it has no app URL, and engine ${target.engine.name} does not relaunch a pinned app`,
      );
    }
    // An engine that navigates opens a URL; only a pinned app (a bundle id or app path) gives it something to launch instead.
    if (!launchesPinnedApp(target, engine.session)) {
      throw new ConfigurationError(
        'APP_URL_REQUIRED',
        `${api}() needs an app URL and target "${target.name}" has none: engine ${target.engine.name} navigates, and the target pins no app to launch`,
      );
    }
    await restart(engine.operation(timeoutMs));
  };

  /** The engine's storage capability, or `UNSUPPORTED_CAPABILITY` naming `api`. */
  const storage = (api: string) => {
    const { captureState, restoreState } = engine.session;
    if (captureState === undefined || restoreState === undefined) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}() cannot run on target "${target.name}": engine ${target.engine.name} has no storage capability`);
    }
    return { capture: captureState, restore: restoreState };
  };

  return {
    baseUrl: target.app.base === undefined ? undefined : baseUrlOf(target.app.base),
    opens: () => target.app.base !== undefined || launchesPinnedApp(target, engine.session),
    opened: () => engine.session.app.opened(),
    open: (api, { restart, timeout }) =>
      steps.run('app', api, restart ? '{ restart: true }' : '', async () => {
        const deadline = new Deadline(timeout ?? lifecycleMs());
        const base = target.app.base;
        if (base === undefined || !navigates()) return relaunchPinnedApp(api, deadline.remaining());
        const { app, windows } = engine.session;
        if (!restart && app.isOpen && windows.addressable) {
          const first = (await windows.list(engine.operation(deadline.remaining()))).find((each) => each.first);
          if (first !== undefined) {
            if (!first.focused) await windows.focus(FIRST_SCREEN, engine.operation(deadline.remaining()));
            return;
          }
        }
        if (restart) {
          const recreate = engine.session.app.restart;
          if (recreate === undefined) {
            throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}({ restart: true }) cannot run on target "${target.name}": engine ${target.engine.name} does not restart its app`);
          }
          await recreate(engine.operation(deadline.remaining()));
        }
        await openAt(base.href, deadline.remaining());
      }),
    openPath: (api, url, options) =>
      steps.run('app', api, String(url), async () => {
        if (typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', `${api} takes the URL to open, as a string`);
        rejectUnknownOptions(api, options, ['timeout']);
        if (!navigates()) {
          throw new ConfigurationError(
            'UNSUPPORTED_CAPABILITY',
            `${api}("${url}") cannot run on target "${target.name}": engine ${target.engine.name} opens no URL or link, it launches the app and takes no path`,
          );
        }
        await openAt(url, stepTimeout(options?.timeout, api) ?? lifecycleMs());
      }),
    close: (api, timeout) =>
      steps.run('app', api, '', async () => {
        const close = engine.session.app.close;
        if (close === undefined) {
          throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}() cannot run on target "${target.name}": engine ${target.engine.name} does not close its app`);
        }
        await close(engine.operation(timeout ?? lifecycleMs()));
      }),
    // Like restore, reset owns the close so a refused operation leaves the running app alone.
    clear: (api) => steps.run('app', api, '', () => engine.session.app.reset(engine.operation(lifecycleMs()))),
    back: (api, options) => steps.run('app', api, '', async () => {
      rejectUnknownOptions(api, options, ['timeout']);
      if (!engine.session.verbs.has('back') || (api === 'screen.back' && !navigates())) {
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}() is unavailable on target "${target.name}"`);
      }
      await engine.session.app.back(engine.operation(stepTimeout(options?.timeout, api) ?? engine.actionTimeout));
    }),
    screenshot: async (api, labelOrOptions, options) => {
      const call = parseAppScreenshotCall(labelOrOptions, options, api);
      return steps.run('app', api, describeAppScreenshot(call), async () => {
        const relative = await captureAppScreenshot(engine, environment.artifacts.dir, call);
        environment.steps.attachArtifact(environment.artifacts.register('screenshot', relative));
        return path.join(environment.artifacts.dir, relative);
      });
    },
    startRecording: (api, options) => {
      const name = options?.name;
      return steps.run('app', api, typeof name === 'string' ? name : '', async () => {
        await recordings.startSpan(name, engine.operation());
      });
    },
    stopRecording: (api) =>
      steps.run('app', api, '', async () => {
        const { ids, videos } = await recordings.stopSpan(engine.operation(), environment.artifacts);
        for (const id of ids) environment.steps.attachArtifact(id);
        // Save the recording before surfacing a pending engine error.
        engine.session.throwPending();
        return videos;
      }),
    readStorage: (api) =>
      steps.run('app', api, '', async () => {
        const { capture } = storage(api);
        const { data, expiresAt } = await capture(engine.operation(lifecycleMs()));
        rememberStorage(data, sessionLedger(environment.session, config.allSecrets), target, expiresAt);
        return data;
      }),
    writeStorage: (api, data) =>
      steps.run('app', api, '', async () => {
        if (!(data instanceof Blob)) throw new TestError('INVALID_ARGUMENT', `${api}() takes the Blob storage.get() returned`);
        const secrets = restorableStorage(`${api}()`, data, target);
        const { restore } = storage(api);
        // The engine replaces the live app only after it accepts the storage. A failed web restore keeps its tabs.
        // Adopt secrets first since the restored app can echo a value this context never configured.
        adoptSecrets(sessionLedger(environment.session, config.allSecrets), secrets);
        await restore({ data }, engine.operation(lifecycleMs()));
      }),
  };
}

/** What an `app` is built from: the lifecycle of its session, and what the engine adds (`EngineExtension.app` and `appOpen`). */
export interface AppParts {
  readonly lifecycle: AppLifecycle;
  /** Read on the first call or member read: the engine's extension is built lazily. */
  readonly extension: () => { readonly app?: object | undefined; readonly appOpen?: ((options?: unknown) => Promise<void>) | undefined } | undefined;
  readonly engineName: string;
}

/** The core members of `app`, which an engine's may not replace. */
const CORE_APP_MEMBERS = ['open', 'close'] as const satisfies readonly (keyof App)[];

/** Each `app` built here, with whether its `open()` opens anything (`opensApp`). */
const appsOpening = new WeakMap<object, () => boolean>();

/**
 * Whether `app.open()` opens something on the app's session: the target's
 * app URL, or the pinned app its handle launches (`launchesPinnedApp`), or
 * an engine's own open. False for an app built elsewhere.
 */
export function opensApp(app: object): boolean {
  return appsOpening.get(app)?.() ?? false;
}

/** Checks what every `app.open()` takes before an engine's open reads it: nothing, or an options object. */
function checkOpenOptions(options: unknown): void {
  if (options === undefined) return;
  if (typeof options === 'string') throw new TestError('INVALID_ARGUMENT', `app.open() takes options, not a path: open one with screen.navigate(${JSON.stringify(options)})`);
  if (!isPlainObject(options)) throw new TestError('INVALID_ARGUMENT', 'app.open() takes { restart, timeout } and the options the engine adds');
}

/** The `app` of a context: `open` and `close`, and what the engine adds beside them. */
export function createApp(parts: AppParts): App {
  const { lifecycle } = parts;
  // Async, so a refused argument rejects as every other failure of the call does.
  const core: App = {
    open: async (options?: AppOpenOptions) => {
      checkOpenOptions(options);
      const engineOpen = parts.extension()?.appOpen;
      if (engineOpen !== undefined) {
        if (typeof engineOpen !== 'function') throw new ConfigurationError('INVALID_CONFIG', `engine ${parts.engineName}: extend().appOpen must be a function`);
        await engineOpen(options);
        // An engine's own open is an open whether or not it built it as a step with `opens`.
        lifecycle.opened();
        return;
      }
      rejectUnknownOptions('app.open', options, ['restart', 'timeout']);
      const restart = options?.restart;
      if (restart !== undefined && typeof restart !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'app.open() option restart must be a boolean');
      stepTimeout(options?.timeout, 'app.open');
      await lifecycle.open('app.open', { restart: restart === true, timeout: options?.timeout });
    },
    close: async (options?: ActionOptions) => {
      rejectUnknownOptions('app.close', options, ['timeout']);
      stepTimeout(options?.timeout, 'app.close');
      await lifecycle.close('app.close', options?.timeout);
    },
  };
  const members = parts.extension()?.app;
  if (members !== undefined) {
    if (typeof members !== 'object' || members === null) throw new ConfigurationError('INVALID_CONFIG', `engine ${parts.engineName}: extend().app must be an object of members`);
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(members))) {
      if ((CORE_APP_MEMBERS as readonly string[]).includes(name)) {
        throw new ConfigurationError('INVALID_CONFIG', `the engine's app member "${name}" would replace the core one of that name; rename it`);
      }
      Object.defineProperty(core, name, descriptor);
    }
  }
  appsOpening.set(core, () => parts.extension()?.appOpen !== undefined || lifecycle.opens());
  return core;
}

/**
 * The test's `app` fixture: the context's `app` with the members kept for
 * tests written for 0.26 (`DeprecatedAppMembers`), each a step named
 * `app.<member>`. A member the engine adds of the same name, as the web's
 * `baseUrl`, is the engine's.
 */
export function withDeprecatedMembers(app: App, lifecycle: AppLifecycle): TestApp {
  const open = app.open.bind(app);
  const shims: DeprecatedAppMembers = {
    baseUrl: lifecycle.baseUrl,
    // Async, so a refused argument rejects as every other failure of the call does.
    open: async (pathOrOptions?: unknown, ...rest: readonly unknown[]): Promise<void> => {
      if (typeof pathOrOptions !== 'string') return open(pathOrOptions as AppOpenOptions | undefined);
      if (rest.some((each) => each !== undefined)) {
        throw new TestError('INVALID_ARGUMENT', `app.open(path) takes no options: use screen.navigate(${JSON.stringify(pathOrOptions)}, options)`);
      }
      await lifecycle.openPath('app.open', pathOrOptions);
    },
    restart: () => open({ restart: true }),
    clearState: async () => {
      await lifecycle.clear('app.clearState');
      await open();
    },
    back: () => lifecycle.back('app.back'),
    screenshot: (labelOrOptions?: string | AppScreenshotOptions, options?: AppScreenshotOptions) => lifecycle.screenshot('app.screenshot', labelOrOptions, options),
    startRecording: (options?: RecordingOptions) => lifecycle.startRecording('app.startRecording', options),
    stopRecording: () => lifecycle.stopRecording('app.stopRecording'),
  };
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(shims))) {
    // `open` is the shim either way: it hands an options object to the app's own.
    if (name !== 'open' && name in app) continue;
    Object.defineProperty(app, name, descriptor);
  }
  return app as TestApp;
}
