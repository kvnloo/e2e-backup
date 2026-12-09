/**
 * The internal session surface the harness consumes for one attempt. It is
 * produced only by `createEngineSession` (the engine-to-session adapter) and
 * is never part of the public API: the locator engine, the agent tiers, and
 * the attempt executor program against it so that revision minting, staleness
 * checks, and capability gating exist exactly once.
 *
 * Re-exports the contract vocabulary so internal modules import one path.
 */

import type {
  EngineCall,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  Momentum,
  NodeRef,
  ObservationPixels,
  PointerAction,
  PointerActionKind,
  ScrollDirection,
  SemanticNode,
  ViewportIntersection,
  ViewportPoint,
  ViewportSize,
} from './contract.ts';
import type { EngineExtension, EngineObserveOptions, EngineScreen, EngineScreenshotOptions, EngineSnapshot, EngineStepFactory, EngineStorageData } from './index.ts';
import type { ComputedStyleProperty, ComputedStyleValues } from './computed-style.ts';
import type { Screen } from '../types.ts';

export type * from './contract.ts';
export { EngineError } from './contract.ts';
export type { EngineObserveOptions, EngineScreen, EngineStorageData } from './index.ts';

/**
 * One operation as the harness builds it: the `EngineCall` an engine
 * receives, before the session adapter adds the timeout to its signal.
 */
export type OperationContext = EngineCall;

/** Where an app log entry came from. */
export type AppLogSource = 'console' | 'error' | 'network' | 'system';

/** One line of what the app did during an attempt, as the trace keeps it. */
export interface AppLogEntry {
  /** Where it came from: the app's `console`, an `error` nothing caught, the `network`, or the `system` the app runs on. */
  readonly source: AppLogSource;
  readonly level: 'error' | 'warning' | 'info';
  /** One line, such as `GET /api/todos 500` or `TypeError: x is undefined`; the trace clips it. */
  readonly text: string;
}

/** The open tabs of a handle, when more than one is: how many, and the focused one's zero-based position. */
export interface ObservedTabs {
  readonly count: number;
  readonly active: number;
}

/** A video segment as the session hands it on: a file under the attempt's artifact directory, by relative path, or a link. */
export type SessionVideoSegment =
  | { readonly path: string; readonly startedAt: string }
  | { readonly url: string; readonly mediaType: string; readonly startedAt: string };

/**
 * The agent's action grammar, by verb. A session derives which verbs its
 * engine can honor from the action kinds the engine declared, so the agent
 * offers the model exactly that vocabulary. The vision-located tap and hover
 * are not verbs of their own: each rides `performAt` when the engine
 * declares its pointer kind, else its node verb on the listed control at
 * the point.
 */
export type GrammarVerb =
  | 'tap'
  | 'doubleTap'
  | 'longPress'
  | 'secondaryTap'
  | 'hover'
  | 'type'
  | 'typeSecret'
  | 'press'
  | 'select'
  /** Sets a checkbox, switch, or radio to a state instead of flipping it; needs `check` and `uncheck`. */
  | 'check'
  | 'scroll'
  /** Brings one listed node into the viewport (`scrollIntoView`). */
  | 'scrollTo'
  /** Pages a list until a node reading a text is in view (`swipe`), for a row the tree has not listed yet. */
  | 'scrollUntil'
  | 'drag'
  | 'upload'
  | 'navigate'
  | 'back'
  /** Sets the viewport size (`Engine.resize`), for checking a layout at another width. */
  | 'resize'
  /** Shows another open tab (`screens.focus`), for a flow that crosses between tabs. */
  | 'switchTab'
  /** Closes an open tab (`screens.close`), such as one the app opened that does not close itself. */
  | 'closeTab'
  | 'tapAt'
  | 'hoverAt'
  /** A drag from one viewport point to another (`dragTo` in `pointerActions`), for a drag the tree does not list. */
  | 'dragAt'
  /** A swipe between two bare viewport points, through the `swipeTo` pointer kind. */
  | 'swipeAt'
  /** Keyboard input to whatever holds focus: `type` and `press` without a target. */
  | 'typeText'
  | 'pressKey'
  | 'dismissKeyboard';

/** Why pixels a caller asked for are not part of an observation. */
export type PixelsWithheld = 'MASKING_UNPROVEN';

export type Observation = ObservationMetadata & (
  | {
      readonly kind: 'semantic';
      readonly tree: SemanticNode;
      readonly truncated: boolean;
      /** The engine's measured keyboard state (`EngineSnapshot.keyboardVisible`); `false` when it measured none, absent only when it did not measure. */
      readonly keyboardVisible?: boolean;
      /** The screenshot, only when its masked regions cover every secure node. */
      readonly pixels?: ObservationPixels;
      /**
       * Why pixels the engine answered with are not here: its masked regions
       * (`maskedRegionCount`) are fewer than the secure nodes, or it withheld
       * the pixels itself and sent the count alone.
       */
      readonly pixelsWithheld?: PixelsWithheld;
    }
  | {
      readonly kind: 'pixels';
      readonly pixels: ObservationPixels;
    }
);

/** Capture identity and geometry, independent of whether semantic evidence exists. */
interface ObservationMetadata {
  /** Stable viewport action reference; it is not evidence that semantic nodes were captured. */
  readonly root: NodeRef;
  /** Where the surface was when captured, when the platform has a location. */
  readonly location?: string;
  /** The open tabs, when more than one is, read off `screens.list`. */
  readonly tabs?: ObservedTabs;
  readonly revision: string;
  readonly capturedAt: string;
  readonly viewport: ViewportSize;
  /**
   * What the engine masked against what it saw. The session judges pixel
   * completeness from these counts: fewer masked regions than secure nodes
   * withholds the pixels and keeps the tree.
   */
  readonly redaction: {
    readonly secureNodeCount: number;
    readonly maskedRegionCount: number;
  };
}

export interface SessionApp {
  /** Opens the app at one resolved URL, or one checked link into it (`Engine.navigate`). */
  open(url: string, operation: OperationContext): Promise<void>;
  /** Navigates back once. */
  back(operation: OperationContext): Promise<void>;
  /** Sets the viewport size in CSS pixels. */
  resize(size: ViewportSize, operation: OperationContext): Promise<void>;
  /** Focuses the open screen at a zero-based index, in the order the screens opened. */
  switchTab(index: number, operation: OperationContext): Promise<void>;
  /** Closes the open screen at a zero-based index, in the order the screens opened. */
  closeTab(index: number, operation: OperationContext): Promise<void>;
  /** Recreates the app context without clearing persisted state; shows nothing until `open`. */
  restart(operation: OperationContext): Promise<void>;
  /** Clears persisted client state and recreates the context; shows nothing until `open`. */
  reset(operation: OperationContext): Promise<void>;
}

/**
 * The session's tabs or windows (`EngineScreens`). Named `windows` here,
 * since `TargetSession.screens` is the trace's route. Each member fails with
 * UNSUPPORTED_CAPABILITY when the engine lacks it.
 */
export interface SessionWindows {
  /** Whether the engine declared `screens`: only then may an operation name a screen. */
  readonly addressable: boolean;
  /** Whether the engine opens a blank screen on request (`EngineScreens.open`). */
  readonly opens: boolean;
  /** The open screens, the first one (`EngineScreen.first`) at the front, the rest in the engine's order. */
  list(operation: OperationContext): Promise<readonly EngineScreen[]>;
  focus(id: string, operation: OperationContext): Promise<void>;
  close(id: string, operation: OperationContext): Promise<void>;
  open(operation: OperationContext): Promise<EngineScreen>;
}

export interface SessionArtifacts {
  /**
   * Captures a redacted screenshot, writes it under the attempt's artifact
   * directory, and returns its artifact-relative path.
   */
  screenshot(label: string | undefined, operation: OperationContext, options?: EngineScreenshotOptions): Promise<string>;
  /** Starts video recording. */
  startVideo?(operation: OperationContext): Promise<void>;
  /** Stops video recording and returns the segments, each file moved under the attempt's artifact directory. */
  stopVideo?(operation: OperationContext): Promise<readonly SessionVideoSegment[]>;
}

/**
 * Where the engine's app log goes. The engine reports from `open` on,
 * before any step records; what arrives before a sink is set waits, up
 * to a bound, and a serial group's members each point it at their own steps.
 */
export interface AppLogRoute {
  /** Takes one entry from the engine, checked: a malformed one is dropped. */
  push(entry: AppLogEntry): void;
  /** Takes one line saying where the app went (a `navigation` event); a blank one is dropped. */
  navigated(line: string): void;
  /** Sends everything from now on, and everything still waiting, to `sink`; undefined holds it again. */
  route(sink: ((event: AppEvent, at: string) => void) | undefined): void;
}

/**
 * Where the files the app downloads go. The engine reports each by absolute
 * path; what arrives before a sink is set waits, and the sink moves each into
 * the attempt's folder and registers it, redacted.
 */
export interface DownloadRoute {
  /** Takes one download the engine reported. */
  push(download: { readonly path: string; readonly suggestedFilename?: string }): void;
  /** Sends every download from now on, and every one still waiting, to `sink`. */
  route(sink: ((download: { readonly path: string; readonly suggestedFilename?: string }) => void) | undefined): void;
}

/** What the app did on its own, as the session passes it on: a log line, or where it went. */
export type AppEvent = { readonly kind: 'log'; readonly entry: AppLogEntry } | { readonly kind: 'navigation'; readonly line: string };

/**
 * Where the screens of an attempt go for its trace: what the engine handed
 * over (a `snapshot` event) and every observation the session took. Without a sink they are dropped; nothing waits for them.
 */
export interface ScreenRoute {
  /** Whether the attempt keeps a trace; without one, nothing is pushed or routed, and the engine is not asked. */
  readonly traced: boolean;
  /** Takes one engine snapshot, checked: a malformed one is dropped. */
  push(snapshot: EngineSnapshot): void;
  /** Sends every screen from now on to `sink`; undefined drops them again. */
  route(sink: ((observation: Observation) => void) | undefined): void;
}

/** What the engine said the handle runs on (`Engine.info`), bounded. */
export interface EnvironmentFacts {
  /** Merges facts in, checked: a non-string value is dropped. */
  push(facts: Readonly<Record<string, string>>): void;
  /** The facts so far, each name and value redacted with `redact`, then clipped; undefined when there are none. */
  read(redact: (text: string) => string): Readonly<Record<string, string>> | undefined;
}

export interface TargetSession {
  /** Grammar verbs the engine can honor, derived from its declared action kinds and hooks. */
  readonly verbs: ReadonlySet<GrammarVerb>;
  /** Action kinds the engine declared for `perform`; empty without the actions capability. */
  readonly actions: ReadonlySet<LocatorActionKind>;
  /** Pointer action kinds the engine declared for `performAt`; empty without the pointer capability. */
  readonly pointerActions: ReadonlySet<PointerActionKind>;
  /** Whether the engine declared `actions.modifiers`, so the tap actions may carry `modifiers`. */
  readonly tapModifiers: boolean;
  /** Whether the engine implements `measureViewportIntersection`, so `toBeInViewport` can refuse before it waits for a match. */
  readonly measuresViewport: boolean;
  /** Captures one atomic agent observation; the harness redacts it downstream. */
  observe(operation: OperationContext, options?: EngineObserveOptions): Promise<Observation>;
  /** Resolves immediately; the runner owns query polling and strictness. */
  locate(expression: LocatorExpression, operation: OperationContext): Promise<readonly NodeRef[]>;
  /** Reads one node from the resolution that minted its ref. */
  read(ref: NodeRef, operation: OperationContext): Promise<SemanticNode>;
  /** Reads requested rendered properties without changing app state. */
  readStyle(ref: NodeRef, properties: readonly ComputedStyleProperty[], operation: OperationContext): Promise<ComputedStyleValues>;
  /** Measures how much of a located node is inside the viewport, checked against the contract's shape. */
  viewportIntersection(ref: NodeRef, operation: OperationContext): Promise<ViewportIntersection>;
  /** Performs exactly one action on a located or observed node. */
  perform(ref: NodeRef, action: LocatorAction, operation: OperationContext): Promise<void>;
  /**
   * Performs a viewport-level swipe: `perform(root, swipe)` on the observation
   * root, observing first when no observation has named it yet.
   */
  swipe(
    direction: ScrollDirection,
    momentum: Momentum | undefined,
    operation: OperationContext,
  ): Promise<void>;
  /**
   * The observation root's ref, which a screen-wide action such as
   * `scrollTo` is performed on; observes first when no observation has
   * named it yet.
   */
  rootRef(operation: OperationContext): Promise<NodeRef>;
  /** Performs one pointer action at a viewport point, in CSS pixels, with no node behind it. */
  performAt(point: ViewportPoint, action: PointerAction, operation: OperationContext): Promise<void>;
  /** Input to whatever holds focus; each member fails with UNSUPPORTED_CAPABILITY when the engine lacks it. */
  readonly keyboard: {
    type(text: string, options: { readonly replace: boolean }, operation: OperationContext): Promise<void>;
    press(key: string, operation: OperationContext): Promise<void>;
    dismiss(operation: OperationContext): Promise<void>;
  };
  readonly app: SessionApp;
  readonly windows: SessionWindows;
  readonly artifacts: SessionArtifacts;
  readonly appLog: AppLogRoute;
  readonly screens: ScreenRoute;
  readonly environment: EnvironmentFacts;
  /** Where the files the app downloads go; see `DownloadRoute`. */
  readonly downloads: DownloadRoute;
  /** Reads the handle's persisted storage for a session envelope. */
  captureState?(operation: OperationContext): Promise<EngineStorageData>;
  /** Replaces the handle's persisted storage with what `captureState` read. */
  restoreState?(state: EngineStorageData, operation: OperationContext): Promise<void>;
  /**
   * Waits for the engine's background handlers (`Engine.flush`), then
   * rethrows the first failure the engine reported through `onError` that
   * no settle threw yet.
   */
  settle(operation: OperationContext): Promise<void>;
  /** Disposes the handle within the operation's budget. Idempotent. */
  close(operation: OperationContext): Promise<void>;
  /**
   * What the engine adds over the handle (`Engine.extend`), its shape
   * checked, with `step` bound to the caller's recorder and budgets and
   * `screen` the focused screen of the caller's. Undefined when the engine
   * adds nothing.
   */
  extend(step: EngineStepFactory, screen: Screen): EngineExtension | undefined;
}
