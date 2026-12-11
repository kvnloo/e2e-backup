/**
 * `launch` from `@e2e-dev/core`: drive a browser or a device from plain code,
 * with no test runner, config file, or report. It prepares the engine,
 * starts one worker scope, and opens the first context on it; `create()`
 * opens more beside it, any number at once, on the same worker.
 */

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { AttemptSettlement } from '../cache/context.ts';
import { resolveProjectConfig, type ResolvedConfig, type ResolvedTarget } from '../config/resolve.ts';
import { isEngineHandle, type AnyEngineExtension, type EngineHandle } from '../engine/index.ts';
import type { SessionEvent } from '../engine/session.ts';
import { tell } from '../engine/session-routes.ts';
import { classifyErrors, E2EError, InfrastructureError, TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { waitAtMost } from '../internal/time.ts';
import { isLaunchedContext, type LaunchedContext } from '../run/context.ts';
import { checkContextName } from '../run/made-contexts.ts';
import type { AttemptGuests, GuestHost, GuestSeat } from '../run/guest-steps.ts';
import { closeGuestSession, closeHost, openWithOutput, throwClosingErrors, type HostOutput } from '../run/host-lifecycle.ts';
import { redactOpening } from '../run/redact-opening.ts';
import { registerProviderKeys, shareStaticSecrets, type SavedSecrets } from '../run/secrecy.ts';
import { restorableStorage } from '../run/storage-blob.ts';
import { openCoreHost, type StandaloneHost } from '../run/standalone.ts';
import type { StandaloneAttempt } from '../run/standalone-attempt.ts';
import type { Agent, AgentConfig, CacheConfig, CacheMode, ContextStorage, TargetApp } from '../types.ts';
import type { EngineAppOf, EngineContextBaseOf } from '../types/fixtures.ts';
import { keyedAgent, keyedCaches } from './agent-cache.ts';
import { currentGuests, FailureWatch, ownedGuest, registerContext, sessionGuest, visitingGuest, waitedOut, type SessionGuest } from './internals.ts';

/**
 * The app a context drives: what `app.open()` opens on a browser, or what a
 * device launches. A target's app without what `launch`
 * has no use for: the app process (`command`, `readyUrl`), which it never
 * runs, and the report's `environment` label. The engine's `validate`
 * checks every field core does not, its own included.
 */
export type LaunchApp = Omit<TargetApp, (typeof HOSTLESS_APP_KEYS)[number]> & { readonly [Key in (typeof HOSTLESS_APP_KEYS)[number]]?: never } & { readonly [field: string]: unknown };

/** The agents a context runs, by name, as an `e2e.config.ts` declares them: `{ default: { model } }`. */
export type AgentsConfig = Readonly<Record<string, AgentConfig | undefined>>;

export interface LaunchOptions {
  /** The app: `url` on a browser; `bundleId` or `appPath` on a device, and `linkBase` for `app.open(path)` there. */
  readonly app?: LaunchApp | undefined;
  /**
   * Secret values by name, at least 6 characters each. Read one with
   * `secrets.get(name)` and pass it to `fill`, `app.basicAuth`, or an
   * agent's params; an agent receives it by name only. The values are
   * redacted from what `screen.tree()` and the agent read, and from the
   * errors a context throws. A locator read such as `textContent()` returns
   * the page's text as it is.
   */
  readonly secrets?: Readonly<Record<string, string>> | undefined;
  /** Storage `context.storage.get()` read on a context of the same engine and app, restored into the first context. */
  readonly storage?: Blob | undefined;
  /**
   * The agents `context.agent` runs, as `e2e.config.ts` declares them:
   * `{ default: { model } }`. The AI SDK loads on the first agent call, not
   * before.
   */
  readonly agents?: AgentsConfig | undefined;
  /** The replay cache of `agent.act`, as `e2e.config.ts` declares it; default `'off'`. */
  readonly cache?: CacheConfig | CacheMode | undefined;
  /** Shows the browser window; default false. Devices ignore it. */
  readonly headed?: boolean | undefined;
  /**
   * Default timeout of one operation in milliseconds: an action, a wait, a
   * read, `app.open()` or `app.restart()`, and the engine's start. Without
   * it an action, a wait, or a read gets 30000, an app open or restart
   * 120000, and the engine's start 60000. An agent step has its own, `act`'s
   * `timeout`.
   */
  readonly timeout?: number | undefined;
  /** Cancels opening, and every context and operation. Disposing still releases what was opened. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Where screenshots, downloads, and recordings are written, from `cwd`.
   * Default: a fresh directory under the system temp directory, deleted
   * when the first context is disposed of.
   */
  readonly artifactsDir?: string | undefined;
  /** The directory upload paths and relative files resolve against, `artifactsDir` and the cache directory included; default `process.cwd()`. */
  readonly cwd?: string | undefined;
  /**
   * What happened outside operations, on any context:
   * - `notice`: progress such as provisioning, downloads, device leases.
   * - `console`, `pageError`, `network`, `system`, `navigation`: what the app
   *   did on its own.
   * - `error`: a failure the engine met on a path no call awaited, such as a
   *   throwing route handler, as a copy without its `cause`. The context's
   *   dispose fails with it too, not the next call.
   *
   * Every event arrives with the secrets redacted, the `app.basicAuth`
   * password among them. What it throws is ignored.
   */
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
}

/** What `context.create()` takes. */
export interface CreateContextOptions {
  /**
   * What a context opened inside a test is called in the test's report:
   * its steps and its video. 1 through 64 ASCII letters, numbers, "_",
   * "-", or "."; never `default`, `video`, `launch-<n>`, or `context-<n>`.
   * Left out, it is `context-<n>`, counted apart from `launch()`'s, so a
   * `create()` added before a `launch()` leaves that one's name as it was.
   */
  readonly name?: string | undefined;
  /** Storage `context.storage.get()` read on a context of the same engine and app, restored into the new context. */
  readonly storage?: Blob | undefined;
  /** Cancels opening the context and every operation on it. */
  readonly signal?: AbortSignal | undefined;
}

/** What every context `launch()` gives has beside what its engine adds. */
export interface CoreContextMembers<Self> extends AsyncDisposable {
  /** Agent steps on this context, with the `agents` `launch` was given. */
  readonly agent: Agent;
  /** The context's persisted storage: cookies and local storage on a browser, app data on a device. */
  readonly storage: ContextStorage;
  /** Opens another context on the same worker, with storage of its own: a second user. Any number may be open at once. */
  create(options?: CreateContextOptions): Promise<Self>;
  /**
   * Ends the context and cancels the calls still running on it: each fails
   * as `CANCELLED`. On the context `launch()` returned, it closes every
   * context `create()` made, then the engine. Idempotent. Throws an
   * `AggregateError` of the failures it found, such as a cleanup that did
   * not finish. `await using` calls it.
   */
  close(): Promise<void>;
}

/**
 * The `app` of a context `launch()` opens on `Engine`: the engine's, with a
 * `baseUrl` undefined when `launch` was given no `app.url`.
 */
export type CoreAppOf<Engine, Own = EngineAppOf<Engine>> = 'baseUrl' extends keyof Own ? Omit<Own, 'baseUrl'> & { readonly baseUrl: string | undefined } : Own;

/** One isolated client of the app on `Engine`: its `app`, its `screen`, the other screens where it has them, and what the engine adds, flat. */
export type CoreContext<Engine = EngineHandle<unknown, string, AnyEngineExtension>> = EngineContextBaseOf<Engine> & { readonly app: CoreAppOf<Engine> } & CoreContextMembers<CoreContext<Engine>>;

const LAUNCH_OPTION_KEYS = ['app', 'secrets', 'storage', 'agents', 'cache', 'headed', 'timeout', 'signal', 'artifactsDir', 'cwd', 'onEvent'] as const;
const CREATE_OPTION_KEYS = ['name', 'storage', 'signal'] as const;
/** The core app fields `launch` refuses: it runs no app process and writes no report. */
const HOSTLESS_APP_KEYS = ['command', 'readyUrl', 'environment'] as const;
/** The finished steps a context keeps, what its agent reads as the steps before its own; a bot's context runs for days. */
const RETAINED_STEPS = 500;

/**
 * Launches `engine`: prepares it (a first-run browser download, a device
 * lease), starts one worker scope, and opens the first context on it.
 * Contexts may share one engine instance across `launch` calls: each call
 * starts its own scope.
 */
export function launch<Engine extends EngineHandle<unknown, string, AnyEngineExtension>>(engine: Engine, options: LaunchOptions = {}): Promise<CoreContext<Engine>> {
  let checked: CheckedLaunch;
  try {
    // Checked before the seat is reserved: a launch these refuse opens nothing the test must answer for.
    checked = checkLaunch(engine, options);
  } catch (cause) {
    return Promise.reject(cause);
  }
  // Reserved before anything is awaited, so the worker is the test's that is launching it and no later one's.
  const owner = currentGuests();
  const reserved = owner === undefined ? undefined : { owner, seat: owner.host() };
  return waitedOut(reserved?.seat, typedFor<Engine>(launchFamily(engine, options, checked, reserved)));
}

/** A context `engine` opened, typed with the engine's members: they are the engine's own, so only the type changes. */
function typedFor<Engine extends EngineHandle<unknown, string, AnyEngineExtension>>(opened: Promise<object>): Promise<CoreContext<Engine>> {
  return opened as Promise<CoreContext<Engine>>;
}

/** The seat of a worker in the test launching it, with the test's offer it was reserved on. */
interface HostSeat {
  readonly owner: AttemptGuests;
  readonly seat: GuestSeat<GuestHost, true>;
}

/** What `launch` reads off its arguments before it reserves a seat: a getter that throws among them throws with no seat to give back. */
interface CheckedLaunch {
  readonly timeout: number | undefined;
  readonly projectRoot: string;
  readonly artifactsDir: string | undefined;
  readonly storage: Blob | undefined;
}

function checkLaunch(engine: unknown, options: LaunchOptions): CheckedLaunch {
  if (!isEngineHandle(engine)) {
    const got = typeof engine === 'function' ? 'a function' : engine === null ? 'null' : typeof engine;
    throw new TestError('INVALID_ARGUMENT', `launch takes an engine as its first argument and got ${got}: call the engine's factory, such as launch(web()) with web from @e2e-dev/web/engine`);
  }
  rejectUnknownOptions('launch', options, LAUNCH_OPTION_KEYS);
  if (options.app !== undefined) checkLaunchApp(options.app);
  checkSignal('launch', options.signal);
  const timeout = options.timeout;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0)) {
    throw new TestError('INVALID_ARGUMENT', 'launch timeout must be a positive integer number of milliseconds');
  }
  return {
    timeout,
    // It throws for a `cwd` that is no path, or a working directory deleted under the process.
    projectRoot: path.resolve(options.cwd ?? process.cwd()),
    artifactsDir: options.artifactsDir,
    storage: checkStorage('launch', options.storage),
  };
}

function checkSignal(api: string, signal: unknown): void {
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TestError('INVALID_ARGUMENT', `${api} signal must be an AbortSignal`);
}

function checkStorage(api: string, storage: unknown): Blob | undefined {
  if (storage === undefined || storage instanceof Blob) return storage;
  throw new TestError('INVALID_ARGUMENT', `${api} storage must be the Blob context.storage.get() returned`);
}

/** Refuses an app `launch` cannot drive. The rest is the engine's `validate`'s to check, when the app is resolved. */
function checkLaunchApp(app: unknown): void {
  if (typeof app !== 'object' || app === null || Array.isArray(app)) {
    throw new TestError('INVALID_ARGUMENT', `launch app must be an object, got ${app === null ? 'null' : Array.isArray(app) ? 'an array' : typeof app}`);
  }
  const refused = HOSTLESS_APP_KEYS.find((key) => Object.hasOwn(app, key));
  if (refused === 'environment') throw new TestError('INVALID_ARGUMENT', 'launch app does not take environment: launch writes no report to label');
  if (refused !== undefined) throw new TestError('INVALID_ARGUMENT', `launch app does not take ${refused}: launch runs no app process, so start the app before launch()`);
}

/** The worker `launch` opened and what every context on it shares. */
interface Family {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly host: StandaloneHost;
  readonly timeout: number | undefined;
  /** The contexts open or opening, each with what ends it alone. */
  readonly open: Set<() => Promise<void>>;
  /** Set once the first context's dispose started: no context opens after it. */
  closing: Promise<void> | undefined;
}

/** Opens the worker `launch` checked and its first context, on the seat `launch` reserved for it when a test is launching it. */
async function launchFamily(engine: EngineHandle<unknown, string, AnyEngineExtension>, options: LaunchOptions, checked: CheckedLaunch, reserved: HostSeat | undefined): Promise<LaunchedContext> {
  const owner = reserved?.owner;
  const seat = reserved?.seat;
  let opened: { readonly config: ResolvedConfig; readonly target: ResolvedTarget; readonly host: StandaloneHost; readonly storage: RestoredStorage | undefined };
  let output: HostOutput;
  /** Stops sharing the secrets with the contexts beside them; set once they are shared. */
  let withdrawSecrets = (): void => undefined;
  try {
    // A temporary directory is made inside the try, so a failure to make it gives the seat back too.
    ({ opened, output } = await openWithOutput(checked.artifactsDir === undefined ? undefined : path.resolve(checked.projectRoot, checked.artifactsDir), 'e2e-core-', ({ dir }) => redactOpening(async () => {
      const env = process.env;
      // Before the engine prepares with it: a failure there can quote a key only this environment holds.
      registerProviderKeys(env);
      const resolved = resolveProjectConfig(
        {
          targets: [{ engine, ...(options.app === undefined ? {} : { app: options.app }) }],
          trace: 'off',
          video: 'off',
          cache: options.cache ?? 'off',
          ...(options.agents === undefined ? {} : { agents: options.agents }),
          ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
          ...(checked.timeout === undefined ? {} : { launchTimeout: checked.timeout, actionTimeout: checked.timeout, assertionTimeout: checked.timeout }),
        },
        { projectRoot: checked.projectRoot, env },
      );
      // Set past resolution, which keeps a run's output inside its project: a program's lives where it says.
      const config: ResolvedConfig = { ...resolved, output: dir };
      const withdrawStatic = shareStaticSecrets(config.allSecrets);
      // What a context of a test's worker came to know stays shared as long: the test can dispose of it and go on reading screens that show it.
      const held: (() => void)[] = [];
      withdrawSecrets = () => {
        withdrawStatic();
        for (const release of held.splice(0)) release();
      };
      const target = config.targets[0]!;
      // Checked before the engine prepares: an expired or mismatched Blob downloads no browser and leases no device.
      const storage = checked.storage === undefined ? undefined : { data: checked.storage, secrets: restorableStorage('launch()', checked.storage, target) };
      const listener = options.onEvent;
      // Wrapped once here, where the program's listener enters: a throw or a rejection of an async one is the program's.
      const onEvent = listener === undefined ? undefined : (event: SessionEvent) => tell(listener, event);
      const host = await openCoreHost({
        config, target, env, headed: options.headed ?? false,
        // Workers name their targets alike, so their artifact folders are named after a token per worker instead.
        // Random, so workers in other processes, worker threads, or copies of this package differ too.
        hostId: randomBytes(12).toString('hex'),
        signal: anySignal(options.signal, seat?.signal),
        onEvent,
        ...(seat === undefined ? {} : { holdSecrets: (release: () => void) => held.push(release) }),
        ...(onEvent === undefined ? {} : { notice: (_target: string, message: string) => onEvent({ type: 'notice', message }) }),
      });
      return { config, target, host, storage };
    })));
  } catch (cause) {
    withdrawSecrets();
    // The seat is settled whatever the opening failed with.
    if (seat?.signal.aborted === true) owner?.gaveUp(cause);
    // The caller meets this rejection, so nothing of the opening is left running in the test.
    else seat?.release();
    throw cause;
  }
  const family: Family = { config: opened.config, target: opened.target, host: opened.host, timeout: checked.timeout, open: new Set(), closing: undefined };
  /** Whether the test that launched the worker has taken charge of its end. */
  let owned = false;
  const disposeAll = (): Promise<void> => {
    family.closing ??= (async () => {
      const errors = await closeHost({
        // Each context's dispose throws what it found, as a program meets it.
        session: async () => (await Promise.all([...family.open].map((dispose) => dispose().then(() => [], classifyErrors)))).flat(),
        host: {
          close: async () => {
            try {
              return await family.host.close();
            } finally {
              // A test that launched the worker keeps its secrets shared until the test ends.
              if (!owned) withdrawSecrets();
            }
          },
        },
        output,
      });
      throwClosingErrors(errors, 'disposing of the context');
    })();
    return family.closing;
  };
  // A worker a test launched is the test's to end: the attempt disposes of it if the test does not.
  owned = seat?.take({ close: disposeAll, release: withdrawSecrets }) === true;
  if (seat !== undefined && !owned) {
    await disposeAll();
    const gaveUp = new E2EError('infrastructure', 'CANCELLED', 'the test that launched the context ended before it was open');
    owner?.gaveUp(gaveUp);
    throw gaveUp;
  }
  // The test that reserved the worker owns its first context too, whatever runs by the time it opens.
  const guest = owner === undefined ? visitingGuest() : ownedGuest(owner, undefined, 'launch()');
  try {
    return await openContext(family, { storage: opened.storage, signal: undefined }, guest, disposeAll);
  } catch (cause) {
    // The caller meets this rejection: the seat of the context that never opened is released, not left for the test to have awaited.
    guest.failed(cause);
    await disposeAll().catch(() => undefined);
    throw cause;
  }
}

/** Storage a context opens with: the Blob, and the secrets it carries, checked against the target it restores into. */
type RestoredStorage = { readonly data: Blob; readonly secrets: SavedSecrets };

/** `create()` on any context of `family`: a sibling on the same worker, for the guest decided when the call was made. */
function createSibling(family: Family, options: CreateContextOptions | undefined): Promise<LaunchedContext> {
  let storage: RestoredStorage | undefined;
  let signal: AbortSignal | undefined;
  let name: string | undefined;
  try {
    // Every option is read here, before the guest seat is reserved: a getter that throws leaves no seat behind.
    if (options !== undefined && (typeof options !== 'object' || options === null)) throw new TestError('INVALID_ARGUMENT', 'context.create() takes { name, storage, signal }');
    rejectUnknownOptions('context.create', options, CREATE_OPTION_KEYS);
    name = options?.name;
    if (name !== undefined) checkContextName(name);
    const data = checkStorage('context.create', options?.storage);
    storage = data === undefined ? undefined : { data, secrets: restorableStorage('context.create()', data, family.target) };
    signal = options?.signal;
    checkSignal('context.create()', signal);
  } catch (cause) {
    return Promise.reject(cause);
  }
  const guest = sessionGuest('context.create()', name === undefined ? undefined : { name, key: name });
  return guest.opening(openContext(family, { storage, signal }, guest, undefined).catch((cause: unknown) => {
    guest.failed(cause);
    throw cause;
  }));
}

/**
 * Opens one context of `family` for `guest`. `disposeAll` is the first
 * context's: its dispose ends the whole family. A sibling's ends itself.
 */
async function openContext(
  family: Family,
  options: { readonly storage: RestoredStorage | undefined; readonly signal: AbortSignal | undefined },
  guest: SessionGuest,
  disposeAll: (() => Promise<void>) | undefined,
): Promise<LaunchedContext> {
  if (family.closing !== undefined) throw disposedOf();
  const { config, target } = family;
  const failures = new FailureWatch();
  const caches = keyedCaches(config.cache, config.projectRoot, target);
  let attempt: StandaloneAttempt | undefined;
  let agent: Agent | undefined;
  let closing: Promise<void> | undefined;
  /** What the steps settled as when the dispose began: read before it cancels the running calls, which would make it a cancelled context's. */
  let settledAtClose: { readonly value: AttemptSettlement | undefined } | undefined;
  // A cancelled context implicates nothing, so its recordings are neither written nor evicted.
  const settlement = (): AttemptSettlement | undefined =>
    settledAtClose !== undefined ? settledAtClose.value : attempt === undefined || attempt.budget.signal.aborted ? undefined : failures.settlement(attempt.steps);
  const closers: (() => Promise<void>)[] = [() => caches.settle(settlement())];
  /** Aborts the opening when the context is disposed of before it is open. */
  const abandoned = new AbortController();
  let opening: Promise<StandaloneAttempt> | undefined;
  const closeOwn = (): Promise<void> => {
    closing ??= (async () => {
      try {
        // Only an opening is cut here: an open context's calls are cancelled by its close, each by name.
        if (attempt === undefined) abandoned.abort(new E2EError('infrastructure', 'CANCELLED', 'the context was disposed of while it was opening'));
        // An opening still running is waited out, so what it opened is closed here and not left behind.
        const opened = attempt ?? await opening?.catch(() => undefined);
        if (opened === undefined) return;
        settledAtClose = { value: settlement() };
        // The running calls end now, not after the cache writes below, which a stalled store could hold up.
        // The cache is disposable: a write still going at the cleanup timeout is left to finish on its own, not waited on.
        opened.cancel();
        throwClosingErrors(await closeGuestSession(opened, guest, closers.map((closer) => () => waitAtMost(closer(), config.cleanupTimeout))), 'disposing of the context');
      } finally {
        // Counted among the family's contexts until it is closed: the first context's dispose awaits this same close before it ends the worker.
        family.open.delete(closeOwn);
      }
    })();
    return closing;
  };
  const dispose = disposeAll ?? closeOwn;
  // Counted among the family's contexts while it opens: the first context's dispose ends it too.
  family.open.add(closeOwn);
  // An engine's open or storage restore can fail with a cause holding a cookie or a proxy password; none of it leaves core.
  opening = redactOpening(() => family.host.openAttempt({
    signal: anySignal(options.signal, guest.signal, abandoned.signal),
    onProgress: failures.onProgress,
    mirror: guest.mirror,
    onScreenshot: guest.screenshot,
    onRecording: guest.recording,
    onRecordingLink: guest.recordingLink,
    onDownload: guest.download,
    // A test that keeps videos keeps one of each context it opens too, when the engine can record it; a program's own context records none.
    ...(guest.recordsVideo ? { video: { keep: 'always', policy: 'best-effort' } as const } : {}),
    cancelsOnClose: {
      closed: () => new E2EError('infrastructure', 'CANCELLED', 'the context is disposed of'),
      cut: (call) => new E2EError('infrastructure', 'CANCELLED', `the context was disposed of while ${call} was running`),
    },
    // No report stands between an operation's error and the program, so the error itself is classified and redacted.
    redactThrown: true,
    retainSteps: RETAINED_STEPS,
    ...(options.storage === undefined ? {} : { state: { state: { data: options.storage.data }, secrets: options.storage.secrets } }),
    environment: () => {
      const cache = caches.cacheFor(undefined);
      return {
        ...(cache === undefined ? {} : { cache }),
        contextOwner: {
          kind: 'launched',
          // A context disposed of, or one of a family that is, opens no sibling: the worker is ending or the caller let it go.
          create: (createOptions) => (closing !== undefined || family.closing !== undefined ? Promise.reject(disposedOf()) : createSibling(family, createOptions as CreateContextOptions | undefined)),
          close: dispose,
          dispose,
          agent: () => (agent ??= keyedAgent(attempt!.agentRuntime, caches)),
        },
      };
    },
  }));
  try {
    attempt = await opening;
  } catch (cause) {
    family.open.delete(closeOwn);
    throw cause;
  }
  if (closing !== undefined) {
    await closing.catch(() => undefined);
    throw new E2EError('infrastructure', 'CANCELLED', 'the context was disposed of while it was opening');
  }
  failures.watch(attempt.steps);
  const opened = attempt;
  if (family.timeout !== undefined) {
    opened.agentRuntime.engine.setDefaultTimeouts({ action: family.timeout, assertion: family.timeout, lifecycle: family.timeout });
  }
  let context: LaunchedContext;
  try {
    // The engine's `context` members are built now: a failure there ends the context it would have opened.
    // Redacted while the session is open, so its secrets are still known; an engine's `extend` can quote one.
    context = await redactOpening(async () => {
      opened.engineMembers();
      const built = opened.fixtures.context;
      if (!isLaunchedContext(built)) throw new InfrastructureError('WORKER_PROTOCOL', 'the context fixture of a launch() attempt is not a launched context');
      return built;
    });
  } catch (cause) {
    await closeOwn().catch(() => undefined);
    throw cause;
  }
  // The engine's members can take a while to build; a dispose of this context or of the family meanwhile closes it.
  if (closing !== undefined || family.closing !== undefined) {
    await closeOwn().catch(() => undefined);
    throw new E2EError('infrastructure', 'CANCELLED', 'the context was disposed of while it was opening');
  }
  Object.freeze(context);
  registerContext(context, { attempt: opened, config, target, closers, settlement });
  if (!guest.attach({ root: config.projectRoot, busy: () => opened.steps.busy, abandonRunning: () => opened.steps.abandonRunning(), close: closeOwn })) {
    await closeOwn();
    throw new E2EError('infrastructure', 'CANCELLED', 'the test that opened the context ended before it was open');
  }
  return context;
}

/** What every call on a context closed fails with, as the docs promise for each operation after `close()`. */
function disposedOf(): E2EError {
  return new E2EError('infrastructure', 'CANCELLED', 'the context is closed');
}

/** A signal that aborts when any of the given ones does; one that never aborts when none is given. */
function anySignal(...signals: readonly (AbortSignal | undefined)[]): AbortSignal {
  const given = signals.filter((signal) => signal !== undefined);
  return given.length === 1 ? given[0]! : AbortSignal.any(given);
}
