/**
 * The engine-to-session adapter. One adapter per handle satisfies the
 * internal `TargetSession` surface over the engine contract, so the agent
 * tier, the judgment tier, the trace cache, and the fixture graph program
 * against one shape. It is the single seam every engine call crosses, which
 * makes it the one place these rules are enforced: a capability the engine
 * does not declare fails loud with `UNSUPPORTED_CAPABILITY` at the moment of
 * use, a `press` key outside the contract grammar fails with
 * `INVALID_ARGUMENT` before any engine sees it, every call's signal aborts
 * at its budget with a timeout reason (`isTimeoutReason`), and anything an
 * engine throws that is not an `EngineError` is normalized to a
 * non-retryable `ENGINE_FAILURE`, so a crashed engine is an infrastructure
 * failure everywhere and never a test failure.
 */

import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  asEngineError,
  ConfigurationError,
  errorMessage,
  isE2EError,
  TestError,
} from '../internal/errors.ts';
import { requireKey } from '../internal/keys.ts';
import { timestamp } from '../internal/ids.ts';
import { MAX_TIMER_MS, pollDelay, sleep } from '../internal/time.ts';
import { bound } from '../internal/text.ts';
import { pixelsProvenMasked } from '../run/secrecy.ts';
import type { EngineDisposable, EngineEvent, EngineHandle, EngineScreen, EngineSnapshot, EngineWorker, VideoSegment } from './index.ts';
import { callTimeoutReason, FIRST_SCREEN, type EngineCall } from './contract.ts';
import { checkExtension, checkIntersection, checkStorage } from './results.ts';
import {
  type AppEvent,
  type AppLogEntry,
  type AppLogRoute,
  type DownloadRoute,
  EngineError,
  type EnvironmentFacts,
  type GrammarVerb,
  type LocatorActionKind,
  type NodeRef,
  type Observation,
  type ObservedTabs,
  type OperationContext,
  type PointerActionKind,
  type SemanticNode,
  type SessionApp,
  type SessionArtifacts,
  type SessionVideoSegment,
  type TargetSession,
} from './surface.ts';

export interface EngineSessionOptions {
  readonly engine: EngineHandle;
  readonly targetName: string;
  /** Absolute directory of the attempt's artifacts: screenshots are written, and videos moved, under it. */
  readonly artifactsDir: string;
  /** Whether the attempt keeps a trace; without one, no screen is taken for it, from the engine or an observation. */
  readonly traced?: boolean;
  /** Where the program that opened the session hears of the handle too; see `EngineSessionListeners`. */
  readonly listeners?: EngineSessionListeners | undefined;
  /** Redacts a caller's label before it names a file, so no secret lands in an artifact path; the session's ledger exists only once the session does. */
  readonly redact?: ((text: string) => string) | undefined;
}

/**
 * A program's own ears on the handle (`launch({ onEvent, onError })`),
 * besides the session's routes. Only what the app did on its own reaches
 * `onEvent` (`console`, `pageError`, `network`, `system`, `navigation`): a
 * download is the attempt's artifact, a snapshot the trace's. A listener
 * that throws is ignored.
 */
export interface EngineSessionListeners {
  readonly onEvent?: ((event: EngineEvent) => void) | undefined;
  readonly onError?: ((error: unknown) => void) | undefined;
}

/** The events a program's `onEvent` hears; see `EngineSessionListeners`. */
const LISTENED_EVENTS: ReadonlySet<unknown> = new Set(['console', 'pageError', 'network', 'system', 'navigation']);

/** Calls a program's listener, which must never fail the engine's call that reported to it. */
function tell<T>(listener: ((value: T) => void) | undefined, value: T): void {
  try {
    listener?.(value);
  } catch {
    // A listener's own failure is the program's, not the session's.
  }
}

/** What `EngineSession.open` hands `EngineWorker.open` besides the session's own callbacks. */
export interface EngineSessionOpenOptions {
  readonly basicAuth?: { readonly username: string; readonly password: string };
  readonly signal: AbortSignal;
}

/**
 * One session and the handle under it. `session` exists before the handle
 * does, so what must be in its ledger before the engine sees anything (basic
 * auth credentials) is registered first; `open` then opens the handle on a
 * worker with the session's routes as its callbacks.
 */
export interface EngineSession {
  readonly session: TargetSession;
  /** Opens the handle. Once only; a session whose open failed holds no handle and needs no close. */
  open(worker: EngineWorker<EngineDisposable>, options: EngineSessionOpenOptions): Promise<void>;
}

/**
 * App log entries one attempt keeps: errors and warnings, and `info` apart
 * so chatter never crowds out an error. The step recorder enforces them; the
 * session holds no more than both while no recorder takes its entries.
 */
export const APP_LOG_LIMITS = { errorsAndWarnings: 200, info: 100 } as const;
/** Navigations held while no step recorder takes them, apart from the log lines so neither crowds out the other. */
const MAX_WAITING_NAVIGATIONS = 50;
/** Downloads held while no sink takes them. */
const MAX_WAITING_DOWNLOADS = 50;
const APP_LOG_LEVELS: ReadonlySet<unknown> = new Set(['error', 'warning', 'info']);

/** The session's app log route; see `AppLogRoute`. */
function createAppLogRoute(): AppLogRoute {
  let sink: ((event: AppEvent, at: string) => void) | undefined;
  const waiting: { event: AppEvent; at: string }[] = [];
  // While no recorder takes them, each kind waits within its own quota, so
  // chatter before the first step never crowds out an error.
  const held = { errorsAndWarnings: 0, info: 0, navigation: 0 };
  const quota = { ...APP_LOG_LIMITS, navigation: MAX_WAITING_NAVIGATIONS };
  const pass = (event: AppEvent): void => {
    if (sink !== undefined) {
      sink(event, timestamp());
      return;
    }
    const kind = event.kind === 'navigation' ? 'navigation' : event.entry.level === 'info' ? 'info' : 'errorsAndWarnings';
    if (held[kind] >= quota[kind]) return;
    held[kind] += 1;
    waiting.push({ event, at: timestamp() });
  };
  return {
    push(entry) {
      if (APP_LOG_LEVELS.has(entry.level) && typeof entry.text === 'string' && entry.text.trim() !== '') {
        pass({ kind: 'log', entry: { source: entry.source, level: entry.level, text: entry.text } });
      }
    },
    navigated(line) {
      if (typeof line === 'string' && line.trim() !== '') pass({ kind: 'navigation', line });
    },
    route(next) {
      sink = next;
      if (sink === undefined) return;
      for (const { event, at } of waiting.splice(0)) sink(event, at);
      held.errorsAndWarnings = 0;
      held.info = 0;
      held.navigation = 0;
    },
  };
}

/** The session's download route; see `DownloadRoute`. */
function createDownloadRoute(): DownloadRoute {
  type Download = Parameters<DownloadRoute['push']>[0];
  let sink: ((download: Download) => void) | undefined;
  const waiting: Download[] = [];
  return {
    push(download) {
      if (sink !== undefined) sink(download);
      else if (waiting.length < MAX_WAITING_DOWNLOADS) waiting.push(download);
    },
    route(next) {
      sink = next;
      if (sink !== undefined) for (const download of waiting.splice(0)) sink(download);
    },
  };
}

/**
 * One engine event as an app log entry. A request is one line, method, URL,
 * and status or error; an error status is a warning from 400 and an error
 * from 500, and a request that failed is an error.
 */
function appLogEntry(event: Extract<EngineEvent, { type: 'console' | 'pageError' | 'network' | 'system' }>): AppLogEntry | undefined {
  switch (event.type) {
    case 'console':
      return { source: 'console', level: event.level, text: event.text };
    case 'pageError':
      return { source: 'error', level: 'error', text: event.text };
    case 'system':
      return { source: 'system', level: event.level, text: event.text };
    case 'network': {
      if (typeof event.method !== 'string' || typeof event.url !== 'string') return undefined;
      const outcome = typeof event.error === 'string' ? event.error : typeof event.status === 'number' ? String(event.status) : '';
      const level = typeof event.error === 'string' || (event.status ?? 0) >= 500 ? 'error' : (event.status ?? 0) >= 400 ? 'warning' : 'info';
      return { source: 'network', level, text: `${event.method} ${event.url}${outcome === '' ? '' : ` ${outcome}`}` };
    }
  }
}

/** Facts `environment` keeps, and the characters of each key and value once redacted. */
const MAX_ENVIRONMENT_FACTS = 8;
const MAX_ENVIRONMENT_KEY_CHARS = 40;
const MAX_ENVIRONMENT_VALUE_CHARS = 200;

/** The session's environment facts; see `EnvironmentFacts`. */
function createEnvironmentFacts(): EnvironmentFacts {
  const facts = new Map<string, string>();
  return {
    push(next) {
      if (typeof next !== 'object' || next === null) return;
      for (const [key, value] of Object.entries(next)) {
        if (typeof value !== 'string' || key.trim() === '' || value.trim() === '') continue;
        // Held whole, however long: a cut before redaction could leave a secret's head behind.
        const name = key.trim();
        if (!facts.has(name) && facts.size >= MAX_ENVIRONMENT_FACTS) continue;
        facts.set(name, value.replace(/\s+/g, ' ').trim());
      }
    },
    // Redacted before it is clipped, so no clip leaves the head of a secret behind.
    read: (redact) =>
      facts.size === 0
        ? undefined
        : Object.fromEntries([...facts].map(([name, value]) => [bound(redact(name), MAX_ENVIRONMENT_KEY_CHARS), bound(redact(value), MAX_ENVIRONMENT_VALUE_CHARS)])),
  };
}

/** Whether an engine handed over a snapshot of the contract's shape, as far as the trace reads it. */
function isEngineSnapshot(value: unknown): value is EngineSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const { root, viewport } = value as Partial<Record<keyof EngineSnapshot, unknown>>;
  return typeof root === 'object' && root !== null && typeof (root as SemanticNode).ref?.id === 'string' && typeof viewport === 'object' && viewport !== null;
}

/**
 * Located refs are pruned oldest-first past this bound so the map cannot grow
 * unboundedly. A single locate with more matches keeps all of its own: the
 * bound is then that locate's size.
 */
const MAX_LOCATED_REFS = 2048;

/** Revision prefixes: the adapter mints `l<n>` for locate, `b<n>` for observe, and `s<n>` for a screen the engine handed over. */
const LOCATE_REVISION_PREFIX = 'l';
const OBSERVE_REVISION_PREFIX = 'b';
const SCREEN_REVISION_PREFIX = 's';

/** How long reading the handle's facts (`Engine.info`) may take after it opens; the facts are optional, so a slow engine gives none. */
const INFO_BUDGET_MS = 5000;

/**
 * Stamps the adapter's revision onto every ref. Engines mint stable ids;
 * the adapter owns revisions, so the staleness rule (act on the newest
 * observation only) holds without every engine reimplementing it.
 */
function stampRevision(node: SemanticNode, revision: string): SemanticNode {
  return {
    ...node,
    ref: { id: node.ref.id, revision },
    ...(node.children === undefined
      ? {}
      : { children: node.children.map((child) => stampRevision(child, revision)) }),
  };
}

function countSecure(node: SemanticNode): number {
  let count = node.states?.secure === true ? 1 : 0;
  for (const child of node.children ?? []) count += countSecure(child);
  return count;
}

/**
 * Normalizes what an engine threw onto the error contract. `EngineError`
 * (from any module copy) and runner errors pass through; anything else is the
 * engine failing outside its contract, reported as infrastructure.
 */
function normalize(cause: unknown, label: string): never {
  if (isE2EError(cause) || asEngineError(cause) !== undefined) {
    throw cause;
  }
  throw new EngineError('ENGINE_FAILURE', `${label} failed: ${errorMessage(cause)}`, {
    retryable: false,
    cause,
  });
}

/**
 * The call an engine receives for `operation`: its signal also aborts when
 * the budget runs out, with the timeout reason `isTimeoutReason` reads.
 * `done` clears the timer once the call settles.
 */
export function engineCall(operation: OperationContext): { readonly call: EngineCall; readonly done: () => void } {
  const timeout = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (operation.timeoutMs <= 0) timeout.abort(callTimeoutReason(operation.timeoutMs));
  else if (operation.timeoutMs <= MAX_TIMER_MS) {
    timer = setTimeout(() => timeout.abort(callTimeoutReason(operation.timeoutMs)), operation.timeoutMs);
    timer.unref?.();
  }
  const call: EngineCall = {
    signal: AbortSignal.any([operation.signal, timeout.signal]),
    timeoutMs: operation.timeoutMs,
    origin: operation.origin,
    ...(operation.screenId === undefined ? {} : { screenId: operation.screenId }),
  };
  return { call, done: () => clearTimeout(timer) };
}

/**
 * The action kinds an engine must declare for each kind-derived grammar
 * verb. `check` sets a state rather than flipping one, so it needs both
 * directions; `fill` unlocks the plain and the secret fill alike.
 */
const KINDS_BY_VERB: readonly (readonly [GrammarVerb, readonly LocatorActionKind[]])[] = [
  ['tap', ['tap']],
  ['doubleTap', ['doubleTap']],
  ['longPress', ['longPress']],
  ['secondaryTap', ['secondaryTap']],
  ['hover', ['hover']],
  ['type', ['fill']],
  ['typeSecret', ['fill']],
  ['press', ['press']],
  ['select', ['selectOption']],
  ['check', ['check', 'uncheck']],
  ['scroll', ['swipe']],
  ['scrollTo', ['scrollIntoView']],
  ['scrollUntil', ['swipe']],
  ['drag', ['dragTo']],
  ['upload', ['setInputFiles']],
];

/**
 * `operation` with what is left of its budget since `startedMs`, for the
 * second call of a step that first reads what it acts on (an observation
 * for the root ref, the open screens for a tab index): `timeout` bounds the
 * whole step, so the read's time comes out of the action's. A read that
 * spent all of it leaves nothing to send the action with.
 */
function leftSince(operation: OperationContext, startedMs: number): OperationContext {
  const timeoutMs = operation.timeoutMs - (Date.now() - startedMs);
  if (timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', 'the first engine call spent the whole budget; nothing was sent', { retryable: false });
  return { ...operation, timeoutMs };
}

/**
 * An engine's `screens.list` answer, asked again while the engine says the
 * failure is one to retry (a window that closed under the read) and the
 * operation's budget lasts. Here, so every caller of every engine gets one
 * contract: `context.screens()`, `waitForScreen`, and each screen's own reads.
 */
async function retryListing(list: (operation: OperationContext) => Promise<readonly EngineScreen[]>, operation: OperationContext): Promise<readonly EngineScreen[]> {
  const startedMs = Date.now();
  let spentMs = 0;
  for (;;) {
    try {
      return await list(spentMs === 0 ? operation : { ...operation, timeoutMs: operation.timeoutMs - spentMs });
    } catch (cause) {
      const elapsedMs = Date.now() - startedMs;
      const wait = pollDelay(elapsedMs);
      // Only while a read can still follow the wait: at the end of the budget the failure being retried stands.
      if (asEngineError(cause)?.retryable !== true || operation.timeoutMs - elapsedMs <= wait) throw cause;
      await sleep(wait, operation.signal);
      spentMs = Date.now() - startedMs;
    }
  }
}

/** The grammar verbs an engine declaration can honor. */
function declaredVerbs(engine: EngineHandle): ReadonlySet<GrammarVerb> {
  const verbs = new Set<GrammarVerb>();
  const kinds = new Set(engine.actions?.kinds ?? []);
  for (const [verb, required] of KINDS_BY_VERB) {
    if (required.every((kind) => kinds.has(kind))) verbs.add(verb);
  }
  const pointer = engine.pointerActions?.kinds ?? [];
  if (pointer.includes('tap')) verbs.add('tapAt');
  if (pointer.includes('hover')) verbs.add('hoverAt');
  if (pointer.includes('dragTo')) verbs.add('dragAt');
  if (pointer.includes('swipeTo')) verbs.add('swipeAt');
  if (engine.back !== undefined) verbs.add('back');
  if (engine.resize !== undefined) verbs.add('resize');
  if (engine.screens !== undefined) {
    verbs.add('switchTab');
    verbs.add('closeTab');
  }
  if (engine.keyboard !== undefined) {
    verbs.add('typeText');
    verbs.add('pressKey');
    if (engine.keyboard.dismiss !== undefined) verbs.add('dismissKeyboard');
  }
  if (engine.navigate !== undefined) verbs.add('navigate');
  return verbs;
}

/** The tab count of a screen listing: two or more screens, the focused one among them; undefined otherwise. */
function observedTabs(listed: readonly EngineScreen[]): ObservedTabs | undefined {
  const active = listed.findIndex((screen) => screen.focused);
  return listed.length >= 2 && active >= 0 ? { count: listed.length, active } : undefined;
}

/** Moves a file the engine wrote into `directory` under a fresh name, across filesystems too. */
async function moveInto(file: string, directory: string, name: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, name);
  try {
    await rename(file, target);
  } catch (cause) {
    if ((cause as { code?: unknown }).code !== 'EXDEV') throw cause;
    await copyFile(file, target);
    await rm(file, { force: true });
  }
  return target;
}

/** A label as a file name: the filename alphabet only, at most 64 characters. */
function fileLabel(label: string | undefined, fallback: string): string {
  return (label ?? fallback).replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64).replace(/^\.+/, '') || fallback;
}

/** The key of what a session remembers for the calls that name no screen; no screen id is empty. */
const ACTIVE_SCREEN = '';

/**
 * Builds one session over an engine. One adapter per handle; revisions are
 * minted per adapter, so refs can never leak across handles.
 */
export function createEngineSession(options: EngineSessionOptions): EngineSession {
  const { engine, targetName, artifactsDir, listeners } = options;
  let handle: EngineDisposable | undefined;
  let revision = 0;
  // What the session remembers of one screen. Each screen an operation names has
  // its own, and so do the calls that name none: a ref never crosses screens.
  interface ScreenMemory {
    /** The root ref of the newest observation, the address of a viewport swipe; unset until the first observation. */
    root: NodeRef | undefined;
    /**
     * Located nodes, cached by id so `read(ref)` answers from the resolution
     * that minted the ref. A read against an older resolution is NODE_STALE,
     * which the locator engine treats as retryable: it re-resolves and reads again.
     */
    readonly located: Map<string, SemanticNode>;
  }
  const memories = new Map<string, ScreenMemory>();
  const memory = (operation: OperationContext): ScreenMemory => {
    const key = operation.screenId ?? ACTIVE_SCREEN;
    let held = memories.get(key);
    if (held === undefined) {
      held = { root: undefined, located: new Map() };
      memories.set(key, held);
    }
    return held;
  };

  /** Drops what is remembered of the screens `listed` no longer holds; the calls that name no screen keep theirs. */
  const forgetClosedScreens = (listed: readonly EngineScreen[]): void => {
    const open = new Set(listed.map((screen) => screen.id));
    if (listed.some((screen) => screen.first)) open.add(FIRST_SCREEN);
    for (const key of memories.keys()) {
      if (key !== ACTIVE_SCREEN && !open.has(key)) memories.delete(key);
    }
  };
  /** A screen the engine reported, refused when its id is the name of the first screen: a call naming it would go to another screen. */
  const checkScreen = (screen: EngineScreen): EngineScreen => {
    if (screen.id === FIRST_SCREEN) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `engine ${engine.name} reported a screen with the id "${FIRST_SCREEN}", which names the first screen wherever a screen id goes and is never an id; the engine must give the screen another id`,
        { retryable: false },
      );
    }
    return screen;
  };

  const unsupported = (what: string): never => {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `target "${targetName}" has no engine capability for ${what}: engine ${engine.name} does not implement it`,
    );
  };

  const requireHandle = (): EngineDisposable => {
    if (handle === undefined) throw new EngineError('INVALID_STATE', `the session on target "${targetName}" has no open handle`, { retryable: false });
    return handle;
  };

  /**
   * One declared member as a guarded call: capability-checked at the moment
   * of use, handed the handle first and the call last, its signal bounded by
   * the operation's budget, and its failure normalized. `defineEngine` bound
   * every member to its body, so the function is called as is.
   */
  const guard =
    <A extends unknown[], R>(what: string, fn: ((handle: EngineDisposable, ...args: [...A, EngineCall]) => Promise<R>) | undefined) =>
    async (operation: OperationContext, ...args: A): Promise<R> => {
      if (fn === undefined) return unsupported(what);
      const current = requireHandle();
      const { call, done } = engineCall(operation);
      try {
        return await fn(current, ...args, call);
      } catch (cause) {
        return normalize(cause, what);
      } finally {
        done();
      }
    };

  let locateRevision = 0;

  const stale = (ref: NodeRef): EngineError =>
    new EngineError('NODE_STALE', `node ${ref.id} is stale; re-resolve`, { retryable: true });

  /**
   * A located ref from a superseded resolution never reaches the engine.
   * Observation refs are exempt: they are checked by the engine against its
   * newest observation, and an engine with stable ids may legitimately hand
   * the same id to both tiers.
   */
  const rejectSupersededLocate = (ref: NodeRef, operation: OperationContext): void => {
    if (!ref.revision.startsWith(LOCATE_REVISION_PREFIX)) return;
    const known = memory(operation).located.get(ref.id);
    if (known !== undefined && known.ref.revision !== ref.revision) throw stale(ref);
  };

  const listScreensRaw = guard('screens', engine.screens?.list);
  const focusScreenRaw = guard('screens', engine.screens?.focus);
  const closeScreenRaw = guard('screens', engine.screens?.close);
  const openScreenRaw = guard('opening a screen', engine.screens?.open);
  const locateRaw = guard('locators (screen)', engine.locate);
  const observeRaw = guard('observation', engine.observe);
  const readStyleRaw = guard('computed styles', engine.readStyle);
  const viewportIntersectionRaw = guard('viewport geometry (toBeInViewport)', engine.measureViewportIntersection);
  const performRaw = guard('actions', engine.perform);
  const actions: ReadonlySet<LocatorActionKind> = new Set(engine.actions?.kinds ?? []);
  const performAtRaw = guard('point actions', engine.performAt);
  const pointerActions: ReadonlySet<PointerActionKind> = new Set(engine.pointerActions?.kinds ?? []);
  const tapModifiers = engine.actions?.modifiers === true;
  const screenshotRaw = guard('screenshots', engine.artifacts?.screenshot);
  const navigateRaw = guard('navigation', engine.navigate);
  const storageGetRaw = guard('storage read', engine.storage?.get);
  const storageSetRaw = guard('storage restore', engine.storage?.set);
  const typeRaw = guard('keyboard input', engine.keyboard?.type);
  const pressRaw = guard('keyboard input', engine.keyboard?.press);
  const startVideoRaw = guard('video recording', engine.artifacts?.startVideo);
  const stopVideoRaw = guard('video recording', engine.artifacts?.stopVideo);
  const flushRaw = guard('flushing background handlers', engine.flush);
  const infoRaw = guard('handle facts', engine.info);
  const resizeRaw = guard('viewport resizing', engine.resize);

  /** The open screen at a zero-based index, in the order the screens opened, as the agent counts tabs. */
  const screenAt = async (index: number, operation: OperationContext): Promise<EngineScreen> => {
    const listed = await listScreensRaw(operation);
    const screen = Number.isSafeInteger(index) ? listed[index] : undefined;
    if (screen === undefined) throw new TestError('ACTION_FAILED', `there is no tab ${String(index + 1)}: ${String(listed.length)} ${listed.length === 1 ? 'is' : 'are'} open`);
    return checkScreen(screen);
  };

  const app: SessionApp = {
    open: (url, operation) => navigateRaw(operation, { url }),
    back: guard('back navigation', engine.back),
    resize: (size, operation) => resizeRaw(operation, size),
    async switchTab(index, operation) {
      const startedMs = Date.now();
      const { id } = await screenAt(index, operation);
      await focusScreenRaw(leftSince(operation, startedMs), { id });
    },
    async closeTab(index, operation) {
      const startedMs = Date.now();
      const listed = await listScreensRaw(operation);
      if (listed.length <= 1) throw new TestError('ACTION_FAILED', 'the last open tab cannot be closed');
      const screen = Number.isSafeInteger(index) ? listed[index] : undefined;
      if (screen === undefined) throw new TestError('ACTION_FAILED', `there is no tab ${String(index + 1)}: ${String(listed.length)} are open`);
      await closeScreenRaw(leftSince(operation, startedMs), { id: checkScreen(screen).id });
      memories.delete(screen.id);
    },
    restart: guard('app restart', engine.restart),
    reset: guard('app state reset', engine.reset),
  };

  let screenshots = 0;
  let videos = 0;
  const artifacts: SessionArtifacts = {
    async screenshot(label, operation, screenshotOptions) {
      const bytes = await screenshotRaw(operation, screenshotOptions ?? {});
      if (!(bytes instanceof Uint8Array)) throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} answered a screenshot with something other than PNG bytes`, { retryable: false });
      screenshots += 1;
      const named = label === undefined || options.redact === undefined ? label : options.redact(label);
      const relative = path.join('screenshots', `${String(screenshots).padStart(3, '0')}-${fileLabel(named, 'screenshot')}.png`);
      await mkdir(path.join(artifactsDir, 'screenshots'), { recursive: true });
      await writeFile(path.join(artifactsDir, relative), bytes);
      return relative;
    },
    ...(engine.artifacts?.startVideo === undefined || engine.artifacts.stopVideo === undefined
      ? {}
      : {
          startVideo: (operation) => startVideoRaw(operation),
          async stopVideo(operation): Promise<readonly SessionVideoSegment[]> {
            const segments: readonly VideoSegment[] = await stopVideoRaw(operation);
            const moved: SessionVideoSegment[] = [];
            for (const segment of segments) {
              if (!('path' in segment)) {
                moved.push(segment);
                continue;
              }
              videos += 1;
              const extension = path.extname(segment.path).replaceAll(/[^A-Za-z0-9.]/g, '') || '.webm';
              const file = await moveInto(segment.path, path.join(artifactsDir, 'video'), `${String(videos).padStart(3, '0')}${extension}`);
              moved.push({ path: path.relative(artifactsDir, file), startedAt: segment.startedAt });
            }
            return moved;
          },
        }),
  };

  let ended = false;
  let screenSink: ((observation: Observation) => void) | undefined;
  let screenRevision = 0;
  /** Hands one screen to the trace; a sink that throws never fails what the session was doing. */
  const traced = options.traced === true;
  const showScreen = (observation: Observation): void => {
    if (!traced) return;
    try {
      screenSink?.(observation);
    } catch {
      // The trace is a reader; it never fails an action.
    }
  };
  const appLog = createAppLogRoute();
  const downloads = createDownloadRoute();
  const environment = createEnvironmentFacts();
  /**
   * Failures the engine reported through `onError` that no settle has thrown
   * yet, oldest first. The attempt fails with the first, so past
   * `MAX_UNSETTLED` the rest are dropped: a handler that throws on every
   * event cannot grow it without bound.
   */
  const unsettled: unknown[] = [];

  const pushScreen = (snapshot: EngineSnapshot): void => {
    if (screenSink === undefined || !isEngineSnapshot(snapshot) || snapshot.treeUnavailable === true) return;
    screenRevision += 1;
    const minted = `${SCREEN_REVISION_PREFIX}${screenRevision}`;
    showScreen({
      kind: 'semantic',
      root: { ...snapshot.root.ref, revision: minted },
      revision: minted,
      capturedAt: new Date().toISOString(),
      ...(snapshot.location === undefined ? {} : { location: snapshot.location }),
      viewport: snapshot.viewport,
      redaction: { secureNodeCount: countSecure(snapshot.root), maskedRegionCount: 0 },
      tree: stampRevision(snapshot.root, minted),
      truncated: snapshot.truncated === true,
    });
  };

  /** Routes one event the engine reported; a malformed one is dropped. */
  const onEvent = (event: EngineEvent): void => {
    if (typeof event !== 'object' || event === null) return;
    switch (event.type) {
      case 'console':
      case 'pageError':
      case 'network':
      case 'system': {
        const entry = appLogEntry(event);
        if (entry !== undefined) appLog.push(entry);
        return;
      }
      case 'navigation':
        appLog.navigated(event.line);
        return;
      case 'download':
        if (typeof event.path === 'string' && path.isAbsolute(event.path)) {
          downloads.push({ path: event.path, ...(typeof event.suggestedFilename === 'string' ? { suggestedFilename: event.suggestedFilename } : {}) });
        }
        return;
      case 'snapshot':
        if (traced) pushScreen(event.snapshot);
        return;
    }
  };

  /** The open screens with the first one at the front, the rest in the engine's order. */
  const listWindows = async (operation: OperationContext): Promise<readonly EngineScreen[]> => {
    const listed = (await retryListing(listScreensRaw, operation)).map(checkScreen);
    forgetClosedScreens(listed);
    const first = listed.findIndex((screen) => screen.first);
    return first <= 0 ? listed : [listed[first]!, ...listed.slice(0, first), ...listed.slice(first + 1)];
  };

  /**
   * The tabs an observation reports, read off the screens in what is left
   * of the observation's budget since `startedMs`; undefined without screens,
   * when reading them fails, or when the observation spent the budget.
   */
  const tabsOf = async (operation: OperationContext, startedMs: number): Promise<ObservedTabs | undefined> => {
    if (engine.screens === undefined) return undefined;
    try {
      return observedTabs(await listScreensRaw(leftSince(operation, startedMs)));
    } catch {
      return undefined;
    }
  };

  const session: TargetSession = {
    verbs: declaredVerbs(engine),
    actions,
    pointerActions,
    tapModifiers,
    measuresViewport: engine.measureViewportIntersection !== undefined,
    app,
    artifacts,
    appLog,
    screens: {
      traced,
      push: pushScreen,
      route(sink) {
        screenSink = sink;
      },
    },
    environment,
    downloads,
    ...(engine.storage === undefined
      ? {}
      : {
          captureState: async (operation) => checkStorage(await storageGetRaw(operation), engine.name),
          restoreState: (state, operation) => storageSetRaw(operation, state),
        }),
    async observe(operation, observeOptions) {
      const startedMs = Date.now();
      const snapshot = await observeRaw(operation, {
        ...(observeOptions?.pixels === true ? { pixels: true } : {}),
        ...(observeOptions?.pixelFallback === true ? { pixelFallback: true } : {}),
        ...(observeOptions?.comparable === true ? { comparable: true } : {}),
        ...(observeOptions?.fullPage === true ? { fullPage: true } : {}),
      });
      const tabs = await tabsOf(operation, startedMs);
      const minted = `${OBSERVE_REVISION_PREFIX}${revision + 1}`;
      const metadata = {
        root: { ...snapshot.root.ref, revision: minted },
        revision: minted,
        capturedAt: new Date().toISOString(),
        ...(snapshot.location === undefined ? {} : { location: snapshot.location }),
        ...(tabs === undefined ? {} : { tabs }),
        viewport: snapshot.viewport,
        redaction: {
          secureNodeCount: countSecure(snapshot.root),
          maskedRegionCount: snapshot.maskedRegionCount ?? 0,
        },
      };
      if (snapshot.treeUnavailable === true) {
        if (observeOptions?.pixelFallback !== true || snapshot.pixels === undefined) {
          throw new TestError('UNSUPPORTED_CAPABILITY', 'unavailable semantics require permitted fallback pixels');
        }
        if (Object.keys(snapshot.root).some((key) => key !== 'ref')) {
          throw new EngineError('INVALID_STATE', 'an unavailable semantic tree must contain only the stable root reference', { retryable: false });
        }
        memory(operation).located.clear();
        revision += 1;
        memory(operation).root = metadata.root;
        return { ...metadata, kind: 'pixels', pixels: snapshot.pixels };
      }
      revision += 1;
      memory(operation).root = metadata.root;
      // Pixels stay only when their masked regions cover every secure node.
      // Pixels or a count the engine answered a pixels request with, short of
      // that proof, are marked instead, so no reader of the observation checks
      // it again. A count with no pixels is the engine withholding them itself,
      // even when the tree it read shows no secure node: a tree read only in
      // part can leave one out. An unavailable tree above has no secure node
      // to count, so its fallback pixels rest on the engine's own proof.
      const captured = observeOptions?.pixels === true && (snapshot.pixels !== undefined || snapshot.maskedRegionCount !== undefined);
      const proven = snapshot.pixels !== undefined && pixelsProvenMasked(metadata.redaction);
      const observation: Observation = {
        ...metadata,
        kind: 'semantic',
        tree: stampRevision(snapshot.root, minted),
        truncated: snapshot.truncated === true,
        ...(snapshot.keyboardVisible === undefined ? {} : { keyboardVisible: snapshot.keyboardVisible }),
        ...(snapshot.pixels === undefined || !proven ? {} : { pixels: snapshot.pixels }),
        ...(captured && !proven ? { pixelsWithheld: 'MASKING_UNPROVEN' as const } : {}),
      };
      showScreen(observation);
      return observation;
    },
    async locate(expression, operation) {
      // An engine answers `visible` inside scopes, filters, and indices, where
      // only it can; the harness holds a top-level query to the same predicate
      // so a direct query never resolves to a node its own state calls hidden.
      const nodes = (await locateRaw(operation, expression)).filter(
        (node) =>
          !(expression.kind === 'query' && expression.query.visible === true) ||
          node.states?.hidden !== true,
      );
      locateRevision += 1;
      const locateRev = `${LOCATE_REVISION_PREFIX}${locateRevision}`;
      const refs: NodeRef[] = [];
      const { located } = memory(operation);
      for (const node of nodes) {
        const stamped = stampRevision(node, locateRev);
        located.delete(stamped.ref.id);
        located.set(stamped.ref.id, stamped);
        refs.push(stamped.ref);
      }
      // The refs just added are the newest, so pruning oldest-first down to
      // this locate's size never evicts them; reading them back as a set works.
      const keep = Math.max(MAX_LOCATED_REFS, refs.length);
      for (const oldest of located.keys()) {
        if (located.size <= keep) break;
        located.delete(oldest);
      }
      return refs;
    },
    async read(ref, operation) {
      if (engine.locate === undefined) unsupported('locators (screen)');
      const node = memory(operation).located.get(ref.id);
      if (node === undefined || node.ref.revision !== ref.revision) throw stale(ref);
      return node;
    },
    readStyle: (ref, properties, operation) => readStyleRaw(operation, ref, properties),
    async viewportIntersection(ref, operation) {
      rejectSupersededLocate(ref, operation);
      return checkIntersection(await viewportIntersectionRaw(operation, ref), engine.name);
    },
    async perform(ref, action, operation) {
      if (!actions.has(action.kind)) unsupported(`the "${action.kind}" action`);
      if ('modifiers' in action && action.modifiers !== undefined && !tapModifiers) {
        unsupported(`modifiers on the "${action.kind}" action`);
      }
      if (action.kind === 'press') requireKey(action.key);
      rejectSupersededLocate(ref, operation);
      if (action.kind === 'dragTo') rejectSupersededLocate(action.target, operation);
      await performRaw(operation, ref, action);
    },
    async swipe(direction, momentum, operation) {
      if (!actions.has('swipe')) unsupported('swipe gestures');
      const swipe = { kind: 'swipe', direction, ...(momentum === undefined ? {} : { momentum }) } as const;
      const { root } = memory(operation);
      if (root !== undefined) return performRaw(operation, root, swipe);
      const startedMs = Date.now();
      const observed = (await session.observe(operation)).root;
      await performRaw(leftSince(operation, startedMs), observed, swipe);
    },
    async rootRef(operation) {
      return memory(operation).root ?? (await session.observe(operation)).root;
    },
    async performAt(point, action, operation) {
      if (!pointerActions.has(action.kind)) unsupported(`the "${action.kind}" action at a point`);
      await performAtRaw(operation, point, action);
    },
    windows: {
      addressable: engine.screens !== undefined,
      opens: engine.screens?.open !== undefined,
      list: listWindows,
      focus: (id, operation) => focusScreenRaw(operation, { id }),
      async close(id, operation) {
        await closeScreenRaw(operation, { id });
        memories.delete(id);
      },
      open: async (operation) => checkScreen(await openScreenRaw(operation)),
    },
    keyboard: {
      type: (text, typeOptions, operation) => typeRaw(operation, { text, ...(typeOptions.replace ? { replace: true } : {}) }),
      press: (key, operation) => {
        requireKey(key);
        return pressRaw(operation, { key });
      },
      dismiss: guard('keyboard dismissal', engine.keyboard?.dismiss),
    },
    async settle(operation) {
      let flushed: { readonly failure: unknown } | undefined;
      if (handle !== undefined && engine.flush !== undefined) {
        try {
          await flushRaw(operation);
        } catch (cause) {
          flushed = { failure: cause };
        }
      }
      // A failure a handler reported comes first: it is what went wrong, and a flush that failed after it never masks it.
      if (unsettled.length > 0) throw unsettled.shift();
      if (flushed !== undefined) throw flushed.failure;
    },
    extend(step, screen) {
      if (engine.extend === undefined) return undefined;
      if (handle === undefined) throw new EngineError('INVALID_STATE', `the session on target "${targetName}" has no open handle`, { retryable: false });
      return checkExtension(engine.extend(handle, step, screen), engine.name);
    },
    // Only this handle ends here, exactly once; the worker belongs to the
    // worker's owner.
    async close(operation) {
      if (ended) return;
      // Latched before a handle exists too: an open that settles after the close disposes what it opened.
      ended = true;
      if (handle === undefined) return;
      const current = handle;
      const { call, done } = engineCall(operation);
      try {
        await current.dispose({ signal: call.signal });
      } catch (cause) {
        normalize(cause, 'disposing the handle');
      } finally {
        done();
      }
    },
  };

  return {
    session,
    async open(worker, openOptions) {
      if (handle !== undefined) throw new EngineError('INVALID_STATE', `the session on target "${targetName}" is already open`, { retryable: false });
      let opened: EngineDisposable;
      try {
        opened = await worker.open({
          ...(openOptions.basicAuth === undefined ? {} : { basicAuth: openOptions.basicAuth }),
          ...(traced ? { traced: true } : {}),
          onEvent: (event) => {
            onEvent(event);
            if (typeof event === 'object' && event !== null && LISTENED_EVENTS.has(event.type)) tell(listeners?.onEvent, event);
          },
          // Kept, never thrown here: the attempt fails with it when it settles.
          onError: (error) => {
            if (unsettled.length < MAX_UNSETTLED) unsettled.push(error);
            tell(listeners?.onError, error);
          },
          signal: openOptions.signal,
        });
      } catch (cause) {
        return normalize(cause, `opening a handle on engine ${engine.name}`);
      }
      if (typeof opened !== 'object' || opened === null || typeof opened.dispose !== 'function') {
        throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} opened a handle with no dispose()`, { retryable: false });
      }
      // An open that outlived the session's close: no one will dispose it but this. One that outlived
      // its signal alone is the caller's to close, so a dispose that fails there retires the worker.
      if (ended) {
        await opened.dispose({ signal: AbortSignal.timeout(LATE_HANDLE_DISPOSE_MS) }).catch(() => undefined);
        throw new EngineError('INVALID_STATE', `the session on target "${targetName}" closed while its handle was opening`, { retryable: false });
      }
      handle = opened;
      if (engine.info !== undefined) {
        const facts = await infoRaw({ signal: openOptions.signal, timeoutMs: INFO_BUDGET_MS, origin: 'test' }).catch(() => undefined);
        if (facts !== undefined) environment.push(facts);
      }
    },
  };
}

/** Failures `onError` keeps for the settle, at most. */
const MAX_UNSETTLED = 16;

/** How long a handle that opened after its session closed gets to dispose. */
const LATE_HANDLE_DISPOSE_MS = 10_000;
