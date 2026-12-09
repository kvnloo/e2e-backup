/**
 * The engine contract: the typed, model-free body of one target.
 *
 * An engine never talks to a model. It declares capabilities - observation,
 * actions, location, storage, artifacts, extensions - and the harness grades
 * what a target can do from what its engine declares: observation unlocks
 * the judgment tier and prompt snapshots, `perform` unlocks the
 * harness-routed node actions (the agent's grammar verbs and the `screen`
 * tier's actions alike), location unlocks `screen`/`expect`. Every piece of
 * model-facing vocabulary is an agent-side `defineTool`.
 *
 * Core knows this contract and never an engine's internals. The one platform
 * noun here is `platform`, the label an engine declares it drives and its
 * target inherits; no member's shape depends on it.
 *
 * The lifecycle has three stages: `prepare` once per run in the orchestrator,
 * `start` once per worker or host, and `open` once per isolated handle (a
 * test's context, and each `context.create()`). Every operation takes the
 * handle first and its `EngineCall` last; core never looks inside a handle
 * beyond its `dispose`.
 *
 * `defineEngine` is the loud manifest: capability detection happens here,
 * synchronously, at config load - a malformed engine fails the run instead
 * of silently demoting itself to a lower tier.
 */

import { engineBrand, engineExtension } from '../internal/brands.ts';
import type { ComputedStyleProperty, ComputedStyleValues } from './computed-style.ts';

export { COMPUTED_STYLE_PROPERTIES, validateComputedStyleProperties } from './computed-style.ts';
export type { ComputedStyleProperty, ComputedStyleValues } from './computed-style.ts';

// Semantics the spec requires every engine to reproduce exactly, exported so
// an engine never carries its own copy: the runner error taxonomy,
// text-pattern matching, locator resolution over a semantic tree, URL
// matching, assertion polling, option-bag validation, the JSON-value rules,
// and the unknown-key check config options get.
export { ConfigurationError, InfrastructureError, isE2EError, TestError } from '../internal/errors.ts';
export { rejectUnknownKeys, rejectUnknownOptions } from '../internal/options.ts';
export { appleUserDefaults, checkLaunchArguments } from '../internal/launch-arguments.ts';
export { validateJsonValue, type JsonValueRules } from '../internal/json-value.ts';
export { describePattern, matchesText, toTextPattern } from '../internal/text.ts';
export { resolveExpression, shownText, type ResolveExpressionOptions } from './resolve.ts';
export type { TextMatch } from '../types.ts';
export { raceAbort } from './timing.ts';
export { isProviderRecording, stopProviderRecording } from './recording.ts';
export type {
  ProviderRecordContext,
  ProviderRecording,
  ProviderRecordingResult,
  ProviderRecordingStopContext,
  ProviderRecordingTarget,
} from './recording.ts';
export { Deadline, pollCondition, ReadWindow, sleep, stepTimeout, withTimeout, withinCleanupBudget, type PollConditionOptions } from '../internal/time.ts';
export { readPngSize } from './png.ts';
export { isRefusedLinkScheme, resolveNavigationUrl, sameSite, siteOf, urlMatches } from '../internal/urls.ts';
export { obj, type WithoutUndefined } from '../internal/objects.ts';
export { customLocator, expectable, scopeScreen, type CustomLocatorOptions } from './extend.ts';
import type { AgentTool, JsonValue, Screen, Secret } from '../types.ts';
import type {
  CustomLocatorExpression,
  EngineCall,
  EngineSpiVersion,
  KeyModifier,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  NodeRef,
  ObservationPixels,
  PointerAction,
  PointerActionKind,
  SemanticNode,
  ViewportIntersection,
  ViewportPoint,
  ViewportSize,
} from './contract.ts';

export type * from './contract.ts';
export {
  ENGINE_ERROR_CODES,
  ENGINE_SPI_VERSION,
  FIRST_SCREEN,
  EngineError,
  KEY_MODIFIERS,
  KEY_NAMES,
  KNOWN_LOCATOR_ACTION_KINDS,
  LOCATOR_ACTION_KINDS,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  POINTER_ACTION_KINDS,
  RETRYABLE_ENGINE_ERROR_CODES,
  isTimeoutReason,
  parseKey,
} from './contract.ts';
export type { AgentTool, AppPermissionState, Expectable, JsonValue, LaunchArgumentValue, LaunchArgumentValues, LaunchArguments, Locator, ResolvedLaunchArguments, Screen, Secret, WebResponse } from '../types.ts';
export { isSecret } from '../secrets.ts';

/**
 * Capability names, read off the members an engine declares. `actions` is
 * `perform`; `location` is `locate`; both require observation, because their
 * refs live in the observation's id space. `pointer` is `performAt`, an
 * action addressed by a viewport point rather than a node, and requires
 * observation because the point is read off its pixels.
 */
export type EngineCapability =
  | 'observation'
  | 'computed-style'
  | 'viewport-intersection'
  | 'actions'
  | 'location'
  | 'pointer'
  | 'keyboard'
  | 'screens'
  | 'storage'
  | 'artifacts';

// =====================================================================
// The engine
// =====================================================================

/** The body of one target: typed, model-free, capability-graded. */
export interface Engine<Handle extends EngineDisposable, WorkerData> {
  // ---- static: read at config load ----

  /** Engine name, for diagnostics. */
  readonly name: string;
  /**
   * Implementation version, recorded as provenance and part of the trace
   * cache identity: an engine that resolves nodes differently must not replay
   * another version's traces, so an unversioned engine is not accepted.
   */
  readonly version: string;
  /** Contract version literal. */
  readonly spiVersion: EngineSpiVersion;
  /**
   * Platform label this engine drives (`web`, `ios`, `android`, or a label of
   * the engine's own). Tests filter on it through `platforms` and tool packs
   * are scoped by it; the harness attaches no meaning to any value.
   */
  readonly platform: string;
  /**
   * Checks the app a target declares, at config load, synchronously. Throw
   * `INVALID_CONFIG` for a field the platform needs and the target left out,
   * or one it cannot drive; core prefixes the target's name. Core checks only
   * `url` and `basicAuth`, and hands `basicAuth.password` over as a
   * placeholder: the password itself reaches `open`. May return a stable, non-secret `appIdentity`
   * (a bundle id, a resolved build path) that binds saved sessions when the
   * app has no `url`.
   */
  validate?(app: EngineAppDeclaration, options: EngineValidateOptions): EngineValidateResult | void;
  /**
   * Read-only checks of this machine for `e2e doctor`: never install,
   * launch, lease, or start anything a check could instead look up. A check
   * that cannot tell reports nothing rather than guess. A throw is reported
   * as one failed check of the target.
   */
  doctor?(options: EngineDoctorOptions): Promise<readonly EngineDoctorCheck[]>;

  // ---- run setup: once per run, in the orchestrator process ----

  /**
   * Gets ready before any worker starts: download a browser, build a device
   * pool, lease cloud resources. Outside every budget and the run's clock.
   * Returns one `WorkerData` entry per worker this engine can serve (at most
   * `options.maxWorkers`) and an optional `dispose`, called after the last
   * worker ends on every exit path. A `prepare` that throws part-way cleans
   * up its own partial leases before it rethrows.
   */
  prepare?(options: EnginePrepareOptions): Promise<EnginePrepareResult<WorkerData>>;

  // ---- worker / host scope ----

  /**
   * Starts one worker or host scope: one browser process, one device slot.
   * Core calls it once per worker process (or `launch()` host, `openHost()`
   * host, MCP session), opens isolated handles through `worker.open()`, and
   * calls `worker.dispose()` when the worker or host ends.
   */
  start(options: EngineStartOptions<WorkerData>): Promise<EngineWorker<Handle>>;

  // ---- operations: handle first, call last ----

  /** capability: observation. One fresh semantic snapshot of the surface. */
  observe?(handle: Handle, options: EngineObserveOptions, call: EngineCall): Promise<EngineSnapshot>;
  /**
   * capability: location - requires observation. Resolves one expression to
   * the nodes it currently matches, once, immediately: the harness owns
   * polling, strictness, and staleness.
   */
  locate?(handle: Handle, expression: LocatorExpression, call: EngineCall): Promise<readonly SemanticNode[]>;
  /**
   * capability: actions - requires observation. One action on a ref this
   * engine minted, from the newest observation or from `locate`, with the
   * platform's actionability checks. A `swipe` on the observation root is the
   * viewport swipe. Throw a retryable `NODE_STALE` when the ref no longer
   * binds and `ACTION_MAY_HAVE_COMMITTED` when input may have reached the
   * app: the harness never blindly repeats an uncertain mutation.
   */
  perform?(handle: Handle, ref: NodeRef, action: LocatorAction, call: EngineCall): Promise<void>;
  /** What `perform` honors. Required with it. */
  readonly actions?: EngineActions;
  /**
   * capability: pointer - requires observation. One pointer action at a
   * viewport point, in the CSS pixels of `SemanticNode.rect`, with no node
   * behind it. Throw `UNSUPPORTED_CAPABILITY` for a declared kind the surface
   * cannot deliver at this particular point.
   */
  performAt?(handle: Handle, point: ViewportPoint, action: PointerAction, call: EngineCall): Promise<void>;
  /** What `performAt` honors. Required with it. */
  readonly pointerActions?: EnginePointerActions;
  /**
   * capability: computed-style - requires observation. Reads only requested,
   * allow-listed rendered properties of a node this engine minted, without
   * changing app state. Throw `NODE_STALE` if the node no longer binds.
   */
  readStyle?(handle: Handle, ref: NodeRef, properties: readonly ComputedStyleProperty[], call: EngineCall): Promise<ComputedStyleValues>;
  /**
   * capability: viewport-intersection - requires location. How much of a
   * node `locate` returned is inside the viewport, for `toBeInViewport`,
   * without scrolling. Throw `NODE_STALE` if the node no longer binds, and
   * `UNSUPPORTED_CAPABILITY` for a node whose geometry the platform does not
   * report.
   */
  measureViewportIntersection?(handle: Handle, ref: NodeRef, call: EngineCall): Promise<ViewportIntersection>;
  /**
   * Facts about what `handle` runs on, for the trace page:
   * `{ browser: 'chromium 141' }`, `{ device: 'iPhone 16' }`. The harness
   * redacts and clips them and keeps a handful.
   */
  info?(handle: Handle, call: EngineCall): Promise<Readonly<Record<string, string>>>;

  // ---- navigation, app lifecycle & quiesce ----

  /**
   * Opens a URL the harness already resolved and checked, or a link into the
   * app under test (a deep link or universal link a device opens).
   */
  navigate?(handle: Handle, options: EngineNavigateOptions, call: EngineCall): Promise<void>;
  /** Navigates back once in the surface's history. */
  back?(handle: Handle, call: EngineCall): Promise<void>;
  /** Sets the viewport in CSS pixels, for this screen and every one opened after it. */
  resize?(handle: Handle, size: ViewportSize, call: EngineCall): Promise<void>;
  /**
   * Recreates the app's execution, keeping persisted storage. An addressable
   * surface ends with nothing shown, and the harness navigates again; a
   * surface without `navigate` relaunches the app itself.
   */
  restart?(handle: Handle, call: EngineCall): Promise<void>;
  /** Clears persisted storage and recreates the app's execution, as `restart` does. */
  reset?(handle: Handle, call: EngineCall): Promise<void>;
  /**
   * Waits for in-flight background handlers (a route or dialog callback)
   * before the harness captures failure evidence and fixes the verdict.
   * Failures go to `onError`, never out of this call.
   */
  flush?(handle: Handle, call: EngineCall): Promise<void>;

  // ---- capability groups ----

  /** capability: keyboard - requires observation. Input to whatever holds focus. */
  readonly keyboard?: EngineKeyboard<Handle>;
  /** capability: screens - requires observation. The handle's tabs or windows, each addressable. */
  readonly screens?: EngineScreens<Handle>;
  /** capability: storage. Reads and replaces persisted app or browser storage. */
  readonly storage?: EngineStorage<Handle>;
  /** capability: artifacts. Screenshots and videos. */
  readonly artifacts?: EngineArtifacts<Handle>;

  // ---- in-process JS extensions ----

  /**
   * Platform-specific test APIs (`context`, `screen`) and agent tools
   * (`agentTools`), built over the handle for an attempt's fixtures. Core may
   * call it more than once for one handle, within an attempt and across the
   * attempts a reused handle serves, so it keeps no state of its own: state that must outlive one
   * call lives on the handle. `step` is bound to that call's step recorder
   * and budgets. `screen` is the
   * focused screen, whichever it is when a call runs, as the context's
   * members act on: build a locator over it with `customLocator`. Only an
   * engine in the test's process has it: an engine across the protocol has
   * none.
   */
  extend?(handle: Handle, step: EngineStepFactory, screen: Screen): EngineExtension;
}

// =====================================================================
// App
// =====================================================================

/** The app as the harness resolved it from the target's declaration. */
export interface EngineApp {
  /**
   * The origin of the app's `url` on the run's port (`scheme://host:port`):
   * where credentials an engine injects into requests go by default. Absent
   * for an app without a URL, a file URL, and a free port the run has not
   * assigned (`e2e doctor`).
   */
  readonly origin?: string;
  /**
   * The registrable domain of the app's `url`, as `siteOf` reads it: whose
   * child frames an observation reads. Absent for an app without a URL or
   * with a file for one.
   */
  readonly site?: string;
  /** The declaration `validate` accepted, with every relative path as written. */
  readonly declared: EngineAppDeclaration;
}

/** HTTP Basic credentials for the app's origin, as a target declares them. */
export interface EngineBasicAuth {
  readonly username: string;
  readonly password: string | Secret;
}

/**
 * The app a target declares, as written, without the app process core runs
 * (`command`, `readyUrl`). Core reads `url` and `basicAuth`; every other
 * field (a bundle id, a build path, launch arguments, permissions, the link
 * base, identity, environment) is the engine's to check in `validate` and
 * read in `prepare` and `start`.
 */
export interface EngineAppDeclaration {
  /** Base URL the target opens, as declared. */
  readonly url?: string;
  /** HTTP Basic credentials for the app's origin. */
  readonly basicAuth?: EngineBasicAuth;
  readonly [field: string]: unknown;
}

// =====================================================================
// Static
// =====================================================================

/** Handed to `validate` beside the declaration. */
export interface EngineValidateOptions {
  /** The `url` names a file on the runner's disk. Refuse it if this surface cannot read local files. */
  readonly fileApp?: boolean;
}

/** What `validate` may return. */
export interface EngineValidateResult {
  /**
   * Stable, non-secret identity of the app (a bundle id, a resolved build
   * path) that binds saved sessions when the app has no `url`.
   */
  readonly appIdentity?: string;
}

/** Handed to `doctor`, once per target in the process `e2e doctor` runs in. */
export interface EngineDoctorOptions {
  readonly app: EngineApp;
  /** Directory relative paths in options and `app` resolve against. */
  readonly projectRoot: string;
  /** Whether `--headed` was passed. */
  readonly headed: boolean;
  /** Aborts 30 seconds in or on interrupt; return within 5 seconds of it. */
  readonly signal: AbortSignal;
  /** One line of progress, streamed to the CLI. */
  readonly onNotice: (line: string) => void;
}

/** One finding of `doctor`. */
export interface EngineDoctorCheck {
  /** What was checked, in kebab case: `browser`, `toolchain`. */
  readonly id: string;
  /**
   * `pass`; `warn` for something a run handles on its own, slower (a
   * first-run download); `fail` for something that stops a run; `skip` for
   * a check that does not apply to this target.
   */
  readonly status: 'pass' | 'warn' | 'fail' | 'skip';
  /** One line: what was found and, unless it passed, what to do. */
  readonly message?: string;
}

// =====================================================================
// Run setup & worker scope
// =====================================================================

/** Handed to every `dispose`. */
export interface EngineDisposeOptions {
  /** Aborts on cleanup timeout or a second Ctrl+C. */
  readonly signal: AbortSignal;
  /**
   * The cleanup budget left when the dispose starts, in milliseconds: when
   * `signal` aborts at the latest, short of a second Ctrl+C. Core always
   * gives it; a caller with no budget of its own may leave it out.
   */
  readonly timeoutMs?: number;
  /**
   * Given when a worker is recycled for a replacement that takes over the
   * same `WorkerData` (a leased cloud device). While it is live, close local
   * connections and keep what the replacement resumes; missing or aborted,
   * clean up for good. It aborts when the permission is revoked (the run
   * ends, a second Ctrl+C, the parent process disconnects), so watch it
   * until the dispose settles. It never cancels the cleanup itself, which
   * `signal` bounds.
   */
  readonly reuseSignal?: AbortSignal;
}

/** Teardown of a `prepare` result, a worker, or an open handle. */
export interface EngineDisposable {
  /** Releases what it holds. `options.signal` aborts on cleanup timeout or a second Ctrl+C. */
  dispose(options: EngineDisposeOptions): Promise<void>;
}

/** Handed to `prepare`, once per run and target in the orchestrator process. */
export interface EnginePrepareOptions {
  /** Opaque run id, for a cloud provider's build names and sweep ledgers. */
  readonly runId: string;
  /** The target being prepared, for a cloud provider's tags and logs. */
  readonly targetName: string;
  readonly app: EngineApp;
  /** Directory relative paths in options and `app` resolve against. */
  readonly projectRoot: string;
  /** The run asked for a visible surface (`--headed`). */
  readonly headed: boolean;
  /** The most workers the run starts for this target. Provision for at most these. */
  readonly maxWorkers: number;
  /** Aborts on interrupt only: provisioning has no budget. */
  readonly signal: AbortSignal;
  /** One line of progress, streamed to the reporter. */
  readonly onNotice: (line: string) => void;
}

/** What `prepare` provisioned. Core calls `dispose` after the last worker is gone, on every exit path. */
export interface EnginePrepareResult<WorkerData> extends Partial<EngineDisposable> {
  /**
   * One entry per worker this engine can serve this run, at most
   * `maxWorkers`: the device that worker drives, the cloud browser it
   * leased. Its length caps the target's workers. Core hands worker `n`
   * entry `n` as `start({ worker })` and never reads inside it; it must be
   * JSON, since it crosses to worker processes. Omit when the engine is
   * unbounded and has nothing to hand over.
   */
  readonly workers?: readonly WorkerData[];
}

/** Handed to `start`, once per worker or host. */
export interface EngineStartOptions<WorkerData> {
  readonly app: EngineApp;
  /** Directory relative paths in options and `app` resolve against. */
  readonly projectRoot: string;
  /**
   * This worker's entry of `EnginePrepareResult.workers`; a replacement
   * worker gets the same one. Absent when `prepare` returned none.
   */
  readonly worker?: WorkerData;
  /** The run asked for a visible surface (`--headed`). */
  readonly headed: boolean;
  /** Aborts on interrupt and when the start exceeds the launch timeout. */
  readonly signal: AbortSignal;
  /** One line of progress, streamed to the reporter. Keep secrets out of it. */
  readonly onNotice: (line: string) => void;
}

/** One worker or host scope, as `start` returns it. */
export interface EngineWorker<Handle extends EngineDisposable> extends EngineDisposable {
  /**
   * Opens one isolated client handle (a browser context, an app instance)
   * with cookies, storage, and app data of its own, running beside any other
   * this worker has open. Core opens one per attempt and one per
   * `context.create()`, and disposes each when its context ends. Throw
   * `UNSUPPORTED_CAPABILITY` when there is no room for another.
   */
  open(options: EngineOpenOptions): Promise<Handle>;
}

// =====================================================================
// Handle lifecycle & events
// =====================================================================

/** Handed to `EngineWorker.open`. */
export interface EngineOpenOptions {
  /**
   * Resolved HTTP Basic credentials for `app.origin`, when the target's app
   * declares `basicAuth`. The harness has already registered the password
   * and the base64 forms of `username:password` for redaction.
   */
  readonly basicAuth?: { readonly username: string; readonly password: string };
  /** The handle keeps a trace: the engine may emit `snapshot` events. */
  readonly traced?: boolean;
  /** Unprompted events on this handle: what the app did, where it went. */
  readonly onEvent?: (event: EngineEvent) => void;
  /**
   * A failure on a path no step awaited (a throwing route or dialog handler,
   * an unhandled native dialog). The attempt fails with the first one, as a
   * step would; an error already classified keeps its code.
   */
  readonly onError?: (error: unknown) => void;
  /** Aborts with the attempt, and when `open` exceeds the launch timeout. */
  readonly signal: AbortSignal;
}

/** One thing the app did on its own, reported through `EngineOpenOptions.onEvent`. */
export type EngineEvent =
  | {
      /** A line of the app's console. */
      readonly type: 'console';
      readonly level: 'error' | 'warning' | 'info';
      readonly text: string;
    }
  | {
      /** An error nothing in the app caught. */
      readonly type: 'pageError';
      readonly text: string;
    }
  | {
      /** A request: failed, or answered with an error status. */
      readonly type: 'network';
      readonly method: string;
      readonly url: string;
      readonly status?: number;
      readonly error?: string;
    }
  | {
      /** The system the app runs on: a crash, an OS log. */
      readonly type: 'system';
      readonly level: 'error' | 'warning' | 'info';
      readonly text: string;
    }
  | {
      readonly type: 'navigation';
      /** Where the app went on its own, as one line: `navigated to /login`, `the app opened a new tab at /help`. */
      readonly line: string;
    }
  | {
      readonly type: 'download';
      /** Absolute path of the downloaded file; core moves it into the attempt's folder, redacted. */
      readonly path: string;
      readonly suggestedFilename?: string;
    }
  | {
      readonly type: 'snapshot';
      /**
       * A screen for the trace: what a `locate` matched against, or one read
       * right after an action. Never an observation: its refs are not valid
       * for `perform`. Only emitted when `traced` was set on `open`.
       */
      readonly snapshot: EngineSnapshot;
    };

// =====================================================================
// Operations
// =====================================================================

export interface EngineNavigateOptions {
  readonly url: string;
}

/** What `perform` honors. */
export interface EngineActions {
  /** The action kinds `perform` honors. Core offers the agent and `screen` exactly these. */
  readonly kinds: readonly LocatorActionKind[];
  /** The tap kinds (`tap`, `doubleTap`, `multiTap`, `secondaryTap`) honor `modifiers`. */
  readonly modifiers?: boolean;
}

/** What `performAt` honors. */
export interface EnginePointerActions {
  /** The pointer action kinds `performAt` honors. */
  readonly kinds: readonly PointerActionKind[];
}

export interface EngineObserveOptions {
  /** Masked pixels of the viewport, or of the whole page with `fullPage`, for the same revision as the tree. */
  readonly pixels?: boolean;
  /** Independently masked pixels may replace a failed semantic capture. */
  readonly pixelFallback?: boolean;
  /**
   * The pixels are compared against a stored screenshot: render what
   * changes on its own outside the app in a fixed state (a status bar's
   * clock, battery, and signal).
   */
  readonly comparable?: boolean;
  /**
   * With `pixels`, the whole scrollable page, with `ObservationPixels.scroll`
   * set. Mask every secure field on the page and count them all in
   * `maskedRegionCount`. Throw `UNSUPPORTED_CAPABILITY` when the surface
   * cannot capture beyond the viewport.
   */
  readonly fullPage?: boolean;
}

/**
 * One fresh semantic snapshot of the surface. The harness owns everything
 * downstream: revision minting, secret redaction, and the observation byte
 * budget apply to every engine equally.
 */
export interface EngineSnapshot {
  /**
   * Where the surface is, as an opaque address the platform understands: a
   * URL, the foreground screen or activity, the front window. Omit when the
   * platform has no notion of a current location.
   */
  readonly location?: string;
  /**
   * The tree under one root whose id is stable across observations, before
   * and after a `restart` or `reset`: `perform(root, swipe)` is the viewport
   * swipe.
   */
  readonly root: SemanticNode;
  /** The viewport `SemanticNode.rect` and `ViewportPoint` are measured in. */
  readonly viewport: ViewportSize;
  /** `root` leaves out nodes that are on the surface (a node cap, a child document it could not enter). */
  readonly truncated?: boolean;
  /** Whether an on-screen keyboard is showing, measured apart from `root`; omit only when not measured. */
  readonly keyboardVisible?: boolean;
  /**
   * Semantic capture timed out: only the stable root ref, and fresh pixels
   * whose masking was proven independently. Requires `pixelFallback`.
   */
  readonly treeUnavailable?: true;
  /** Masked pixels, when requested and producible. */
  readonly pixels?: ObservationPixels;
  /**
   * Regions masked in the screenshot; the harness checks it covers every
   * secure node. A count with no `pixels` always reads as withheld.
   */
  readonly maskedRegionCount?: number;
}

// =====================================================================
// Groups
// =====================================================================

export interface EngineTypeOptions {
  readonly text: string;
  /** Clears the field first. */
  readonly replace?: boolean;
}

export interface EnginePressOptions {
  /** One key of the contract grammar: `Enter`, `Tab`, `a`. */
  readonly key: string;
  /** Modifiers held for the key. */
  readonly modifiers?: readonly KeyModifier[];
}

/**
 * capability: keyboard - requires observation. Input to whatever holds
 * focus, with no node behind it.
 */
export interface EngineKeyboard<Handle> {
  /**
   * Types into the focused field through the platform's keyboard path, so
   * the app receives the key events a person's typing makes. Throw
   * `NOT_ACTIONABLE` when nothing that accepts text has focus.
   */
  type(handle: Handle, options: EngineTypeOptions, call: EngineCall): Promise<void>;
  /** Sends one key, with optional held modifiers, to whatever holds focus. */
  press(handle: Handle, options: EnginePressOptions, call: EngineCall): Promise<void>;
  /** Hides an on-screen keyboard. Platforms without one leave it out. */
  dismiss?(handle: Handle, call: EngineCall): Promise<void>;
}

/** One open screen of a handle: a tab, or a window. */
export interface EngineScreen {
  /** Never reused within a handle, and never `FIRST_SCREEN`. */
  readonly id: string;
  /** Its title as a user reads it; empty when it has none. */
  readonly title: string;
  /** Where it is, as `EngineSnapshot.location` would say. */
  readonly location?: string;
  /** A call that names no `screenId` goes to it. */
  readonly focused: boolean;
  /** `FIRST_SCREEN` names it. */
  readonly first: boolean;
}

/** Names one screen. */
export interface EngineScreenTarget {
  readonly id: string;
}

/**
 * capability: screens - requires observation. The screens of a handle, each
 * addressable: an engine that declares it honors `EngineCall.screenId` on
 * every call that reads or acts on a screen. Every `id` takes
 * `FIRST_SCREEN` too; an id that names no open screen is `ACTION_FAILED`.
 */
export interface EngineScreens<Handle> {
  /** The open screens, in the order they opened. */
  list(handle: Handle, call: EngineCall): Promise<readonly EngineScreen[]>;
  /** Makes a screen the focused one and brings it to the front. */
  focus(handle: Handle, options: EngineScreenTarget, call: EngineCall): Promise<void>;
  /** Closes a screen; the engine focuses another when it was focused. */
  close(handle: Handle, options: EngineScreenTarget, call: EngineCall): Promise<void>;
  /** Opens a blank screen, neither focused nor first. Absent where only the app opens screens. */
  open?(handle: Handle, call: EngineCall): Promise<EngineScreen>;
}

/** Persisted storage, as `storage.get` reads it and `storage.set` replaces it. */
export interface EngineStorageData {
  /**
   * Opaque bytes the harness encrypts. The run's session store binds them to
   * the engine, its version, the platform, and the app; an exported
   * `SessionState` binds them to the engine name, the platform, and the app
   * alone, so a newer engine version restores it.
   */
  readonly data: Uint8Array;
  /** ISO-8601 time from which the storage is known to be invalid; the session store refuses it after. */
  readonly expiresAt?: string;
}

/**
 * capability: storage. Persisted app or browser storage (cookies, local
 * storage, an app container). It is a credential: the harness encrypts it
 * at rest with a per-run key and never logs, reports, digests, or sends it
 * to a model. An engine must not persist, cache, or log it, or echo it in an
 * error.
 */
export interface EngineStorage<Handle> {
  /** Reads the handle's persisted storage. */
  get(handle: Handle, call: EngineCall): Promise<EngineStorageData>;
  /** Replaces the handle's whole persisted storage with what `get` returned. Never a merge. */
  set(handle: Handle, storage: EngineStorageData, call: EngineCall): Promise<void>;
}

/** capability: artifacts. Screenshots and videos. */
export interface EngineArtifacts<Handle> {
  /**
   * A PNG screenshot with secure fields masked at the source, as bytes: the
   * harness names and writes the file. Throw `UNSUPPORTED_CAPABILITY` when
   * the surface cannot capture `options.fullPage`.
   */
  screenshot(handle: Handle, options: EngineScreenshotOptions, call: EngineCall): Promise<Uint8Array>;
  /**
   * Starts recording the surface. Declared with `stopVideo`. A handle may
   * start and stop more than once, never overlapping.
   */
  startVideo?(handle: Handle, call: EngineCall): Promise<void>;
  /** Stops recording and returns every segment written, in order. */
  stopVideo?(handle: Handle, call: EngineCall): Promise<readonly VideoSegment[]>;
}

/** What `artifacts.screenshot` captures when it is not the viewport. */
export interface EngineScreenshotOptions {
  /** The whole scrollable page, every secure field on it masked. */
  readonly fullPage?: boolean;
  /**
   * The part of the page to keep, in CSS pixels from the page's top-left
   * corner, finite and non-empty as the harness checked. Throw
   * `TestError('INVALID_ARGUMENT')` when none of it is on the page.
   */
  readonly clip?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/**
 * One recorded video: a local file the harness moves into the attempt's
 * folder, or a recording a hosted service keeps, by URL.
 */
export type VideoSegment = VideoFile | VideoLink;

/** A video file on this machine. */
export interface VideoFile {
  /** Absolute path; the harness moves the file into the attempt's folder. */
  readonly path: string;
  /** When the segment started recording, as an ISO timestamp. */
  readonly startedAt: string;
}

/** A recording a hosted service keeps: the report links to it and the runner never downloads it. */
export interface VideoLink {
  /** `http(s)` URL of the recording. */
  readonly url: string;
  /** Media type of what the URL serves: `video/mp4`, or `text/html` for a player page. */
  readonly mediaType: string;
  /** When the recording started, as an ISO timestamp. */
  readonly startedAt: string;
}

// =====================================================================
// Engine extensions (in-process JS engines)
// =====================================================================

/** What `extend(handle, step, screen)` returns. */
export interface EngineExtension<Context extends object = Record<string, unknown>> {
  /**
   * Members copied onto the test's `context`. Each is a test fixture of its
   * name too, and on a `launch()` session, the same object: the deprecated
   * alias of `context.<name>`. A member may not shadow a core one, nor take
   * a core fixture's name (`INVALID_CONFIG`).
   */
  readonly context?: Context;
  /**
   * Members copied onto each screen of the handle, built once per screen.
   * `step` there is bound to that screen's `screenId`. Requires `screens`.
   * The context's own screen gets `info.id` `FIRST_SCREEN`, with `first` set.
   */
  readonly screen?: (screen: Screen, info: EngineScreen, step: EngineStepFactory) => Record<string, unknown>;
  /**
   * Platform-specific tools offered to the agent beside the built-in grammar,
   * by the name the model calls each one: `defineTool` values, as an agent's
   * `tools` are. A name a configured agent tool holds too is `INVALID_CONFIG`.
   */
  readonly agentTools?: Readonly<Record<string, AgentTool>>;
}

/**
 * The step builder `extend` and `EngineExtension.screen` receive, bound to
 * one handle (and screen). The function it returns records one step per
 * call, resolves its budget, and passes `run` the `EngineCall` first.
 */
export type EngineStepFactory = <Args extends unknown[], Result>(
  options: EngineStepOptions<Args>,
  run: (call: EngineCall, ...args: Args) => Promise<Result>,
) => (...args: Args) => Promise<Result>;

/** How one step `EngineStepFactory` builds is recorded and budgeted. */
export interface EngineStepOptions<Args extends unknown[]> {
  /** The step's API name in reports and traces, such as `browser.goto`. */
  readonly name: string;
  /** Step kind in reports and traces; `resource` by default. */
  readonly kind?: 'resource' | 'assertion';
  /** The step's label; arguments reach reports only through it. */
  readonly label?: (...args: Args) => string;
  /**
   * The step's budget: one of the harness's (`action` by default), a number
   * of milliseconds, `false` when the step owns its deadline, or a function
   * of the arguments (undefined: the action timeout).
   */
  readonly timeout?: 'action' | 'assertion' | 'test' | number | false | ((...args: Args) => number | undefined);
  /**
   * Milliseconds added to the budget `timeout` resolves to, for the time
   * these arguments ask on top of the action itself, such as the delays a
   * paced `keyboard.type` waits through. Ignored with `timeout: false`.
   */
  readonly extraTime?: (...args: Args) => number;
  /** The step verifies something; assertions do by default. */
  readonly verifies?: boolean;
}

export type { CustomLocatorExpression };

/**
 * A validated engine: branded, frozen, capabilities computed. `Context` is
 * what its `extend` adds to the test's `context`, so `launch` from
 * `@e2e-dev/core` types a session without a hand-written argument; it is a
 * type only, and no handle carries a value under `engineExtension`.
 */
export interface EngineHandle<
  Handle extends EngineDisposable = EngineDisposable,
  WorkerData = unknown,
  Platform extends string = string,
  Context extends object = {},
> extends Engine<Handle, WorkerData> {
  readonly [engineBrand]: true;
  readonly capabilities: ReadonlySet<EngineCapability>;
  readonly [engineExtension]?: Context;
  readonly platform: Platform;
}

/** JSON as the engine protocol carries it, for `WorkerData` that crosses processes. */
export type EngineWorkerData = JsonValue;

export { defineEngine, isEngineHandle, type EngineSpec } from './manifest.ts';

export { connectEngine, type ConnectEngineOptions, type RemoteHandle } from './protocol/client.ts';
export { describeEngine } from './protocol/manifest.ts';
export { serveEngine } from './protocol/server.ts';
export {
  loopbackTransport,
  socketTransport,
  spawnTransport,
  type EngineTransport,
  type SocketTransportOptions,
  type SpawnTransportOptions,
  type TransportConnection,
  type TransportContext,
} from './protocol/transport.ts';
export { ENGINE_METHODS, ENGINE_PROTOCOL_VERSION, type EngineManifest, type EngineMethod } from './protocol/protocol.ts';
export type { MessageStreams } from './protocol/connection.ts';
