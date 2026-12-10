/**
 * What the page did on its own during an attempt: for the harness's app log,
 * console output, exceptions nothing caught, requests that failed, and
 * responses with an error status; apart from it, where the page went (a
 * navigation, a new tab, a frame loading). These are the first things to
 * read when a step fails because the app broke rather than the test.
 */

import type { BrowserContext, ConsoleMessage, Frame, Page, Response } from 'playwright-core';
import type { EngineEvent, LogLevel, LogLocation } from '@e2e-dev/core/engine';

/** The level of each console message type that is not `info`, which the rest (`log`, `dir`, `table`, ...) are. */
const CONSOLE_LEVELS: Readonly<Record<string, LogLevel>> = {
  error: 'error',
  assert: 'error',
  warning: 'warning',
  debug: 'debug',
  trace: 'debug',
  verbose: 'debug',
};

/** The screen a page's console messages and errors belong to: its tab's id, and whether `FIRST_SCREEN` names that tab. */
export interface PageScreen {
  readonly id: string;
  readonly first: boolean;
}

/**
 * Console messages, and errors apart, that a page that may yet join the tabs
 * holds, the oldest of each dropped first, so chatter never pushes an error out.
 */
const HELD_LOG_LIMIT = 500;

/** What a page logs: a console message, or an error nothing caught. */
type PageLogKind = 'console' | 'pageError';

/** Hands on one console message or error with the screen of the tab it came from. */
type DeliverLog = (screen: PageScreen | undefined) => void;

/** Documents that are no place the app went: a fresh tab, an inline frame. */
const NO_PLACE = new Set(['about:blank', 'about:srcdoc']);

/** What the app log asks the engine to tell its own navigations from the app's. */
export interface NavigationLog {
  /** Whether the engine is navigating the tab `page` is open in, shown or not: the step that asked for it already tells it. */
  readonly ownNavigation: (page: Page) => boolean;
  /** The tab the attempt shows; every other page is a tab in the background. */
  readonly testPage: () => Page | undefined;
  /**
   * Hands `deliver` the screen of the tab `page` is or was, which its console
   * message or error of `kind` names, once known; never for a page that is
   * no part of the attempt.
   */
  readonly withScreen: (page: Page, kind: PageLogKind, deliver: DeliverLog) => void;
}

/**
 * Which screen each page's console messages and errors name. What a page
 * logs before it joins the tabs waits until it joins, is known not to, or
 * closes. A tab a persistent browser had open beside its own is no part of
 * the attempt, and what it logs is dropped; so is what the browser's own
 * tab logs until the attempt takes it for its first page.
 */
export class PageLogTracker {
  /** The screen of each page that was one of the attempt's tabs, kept after the tab closes. */
  private readonly screens = new WeakMap<Page, PageScreen>();
  /** What each held page logged, until it joins, is known not to, or closes. */
  private readonly held = new WeakMap<Page, { readonly kind: PageLogKind; readonly deliver: DeliverLog }[]>();
  /** Tabs a persistent browser had open beside its own. */
  private readonly foreign = new WeakSet<Page>();
  /** The targets of those tabs, which a reconnect finds them by. */
  private readonly foreignTargets = new Set<string>();
  /** A persistent browser's own tab while it still shows its document from before the attempt. */
  private readonly earlier = new WeakSet<Page>();
  /** That tab's target, which a reconnect finds it by, until the attempt takes it. */
  private earlierTarget: string | undefined;

  /**
   * Hands `deliver` the screen of the tab `page` is or was: at once for a
   * tab, and for a held page once it joins, is known not to, or closes.
   * Undefined for a page that never joined; never called for a foreign tab.
   */
  withScreen(page: Page, kind: PageLogKind, deliver: DeliverLog): void {
    if (this.earlier.has(page)) return;
    const held = this.held.get(page);
    if (held !== undefined) {
      held.push({ kind, deliver });
      if (held.filter((each) => each.kind === kind).length > HELD_LOG_LIMIT) {
        held.splice(held.findIndex((each) => each.kind === kind), 1);
      }
      return;
    }
    if (!this.foreign.has(page)) deliver(this.screens.get(page));
  }

  /** Holds what `page` logs until it joins the tabs, is known not to, or closes. */
  hold(page: Page): void {
    if (this.held.has(page) || this.screens.has(page) || this.foreign.has(page)) return;
    this.held.set(page, []);
    page.once('close', () => { this.release(page); });
  }

  /** `page` joined the tabs as `screen`: what it held, and what it logs from now on, names it. */
  assign(page: Page, screen: PageScreen): void {
    this.screens.set(page, screen);
    this.release(page);
  }

  /** Hands on what `page` logged while it was held, with its screen when it joined the tabs. */
  release(page: Page): void {
    const held = this.held.get(page);
    if (held === undefined) return;
    this.held.delete(page);
    const screen = this.screens.get(page);
    for (const { deliver } of held) deliver(screen);
  }

  /** Marks `page`, of the target `targetId`, as a tab a persistent browser had open beside its own. */
  ignore(page: Page, targetId: string): void {
    this.foreign.add(page);
    this.foreignTargets.add(targetId);
  }

  /** Drops what `page`, the browser's own tab of the target `targetId`, logs until the attempt takes it (`take`). */
  leaveOutUntilTaken(page: Page, targetId: string): void {
    this.earlier.add(page);
    this.earlierTarget = targetId;
  }

  /** Whether `page` is the browser's own tab the attempt has not taken yet. */
  isLeftOutUntilTaken(page: Page): boolean {
    return this.earlier.has(page);
  }

  /** The attempt took `page`, off its earlier document, for its first page: what it logs from now on waits until it joins the tabs. */
  take(page: Page): void {
    this.earlier.delete(page);
    this.earlierTarget = undefined;
    this.hold(page);
  }

  /** After a reconnect, `to` is the page of the tab that was on `from`. */
  remap(from: Page, to: Page): void {
    const screen = this.screens.get(from);
    if (screen !== undefined) this.screens.set(to, screen);
  }

  /**
   * After a reconnect has remapped the tabs: hands on what `page` held, or
   * drops it for a foreign tab and for the browser's own tab not taken yet,
   * which the browser replays its earlier document's entries to.
   */
  reconnected(page: Page, targetId: string): void {
    if (this.foreignTargets.has(targetId)) {
      this.foreign.add(page);
    } else if (targetId === this.earlierTarget) {
      this.earlier.add(page);
    } else {
      this.release(page);
      return;
    }
    this.held.delete(page);
  }
}

/**
 * Chrome's and WebKit's console echo of a failed load, which the network
 * lines already tell. The browser logs it with no arguments, where an
 * app's own `console.error('Failed to load resource: ...')` has one.
 */
const LOAD_ECHO = 'Failed to load resource:';

/**
 * Whether a failed request is one the browser cancelled because the page
 * moved on, not the app failing: Chromium's and Firefox's abort codes, and
 * WebKit's text, read the way Playwright reads each browser's cancellation.
 */
function isCancelled(errorText: string): boolean {
  return errorText === 'net::ERR_ABORTED' || errorText === 'NS_BINDING_ABORTED' || errorText.includes('cancelled');
}

/** Reports the context's console output, uncaught exceptions, failed requests, and navigations to `emit`, from now on. */
export function installAppLog(context: BrowserContext, emit: (event: EngineEvent) => void, navigation: NavigationLog): void {
  const report = (event: EngineEvent): void => {
    try {
      emit(event);
    } catch {
      // The harness's sink never fails a page event.
    }
  };
  const went = (line: string): void => report({ type: 'navigation', line });
  /** Reports an event from `page` with its screen's `screenId` and `firstScreen`; none for a service worker's, or a page that never joined the tabs. */
  const reportFrom = (page: Page | null, event: Extract<EngineEvent, { type: 'console' | 'pageError' }>): void => {
    if (page === null) {
      report(event);
      return;
    }
    navigation.withScreen(page, event.type, (known) => {
      report(known === undefined ? event : { ...event, screenId: known.id, ...(known.first ? { firstScreen: true } : {}) });
    });
  };
  context.on('console', (message) => {
    const text = message.text();
    if (text.trim() === '' || (text.startsWith(LOAD_ECHO) && message.args().length === 0)) return;
    const location = consoleLocation(message);
    reportFrom(message.page(), {
      type: 'console',
      level: CONSOLE_LEVELS[message.type()] ?? 'info',
      text,
      ...(location === undefined ? {} : { location }),
    });
  });
  context.on('weberror', (webError) => {
    const { name, message, stack = '' } = webError.error();
    reportFrom(webError.page(), { type: 'pageError', error: { name, message, stack } });
  });
  context.on('requestfailed', (request) => {
    const failure = request.failure()?.errorText ?? 'failed';
    if (isCancelled(failure)) return;
    report({ type: 'network', method: request.method(), url: request.url(), error: failure });
  });
  context.on('response', (response) => {
    const status = response.status();
    if (status < 400 || isMissingFavicon(response)) return;
    const statusText = response.statusText();
    report({ type: 'network', method: response.request().method(), url: response.url(), status, ...(statusText === '' ? {} : { statusText }) });
  });
  /** The URL each tab the app opened was told at, which its first navigation commits and need not tell again. */
  const announced = new WeakMap<Page, string>();
  /** Tabs the app opened with no document yet, told once one commits; a download leaves its tab so for good. */
  const unannounced = new WeakSet<Page>();
  const opened = (url: string): void => {
    const at = NO_PLACE.has(url) ? '' : ` at ${url}`;
    went(`the app opened a new tab${at}`);
  };
  const watch = (page: Page): void => {
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && unannounced.has(page)) {
        if (page.url() === '') return;
        unannounced.delete(page);
        opened(page.url());
        return;
      }
      if (frame === page.mainFrame() && announced.has(page)) {
        const at = announced.get(page);
        announced.delete(page);
        if (frame.url() === at) return;
      }
      const line = navigationLine(page, frame, page !== navigation.testPage(), navigation);
      if (line !== undefined) went(line);
    });
    // A tab the app opened (`window.open`, a `target="_blank"` link); the screen stays on its tab.
    page.on('popup', (tab) => {
      const url = tab.url();
      if (url === '') {
        unannounced.add(tab);
        return;
      }
      announced.set(tab, url);
      opened(url);
    });
  };
  for (const page of context.pages()) watch(page);
  context.on('page', watch);
}

/**
 * `navigated to /checkout`, `a background tab navigated to /help`, `frame
 * "pay" loaded /embed`: one navigation as a line, or undefined for one not
 * worth telling.
 */
function navigationLine(page: Page, frame: Frame, background: boolean, navigation: NavigationLog): string | undefined {
  const url = frame.url();
  if (NO_PLACE.has(url) || url.startsWith('data:')) return undefined;
  if (frame === page.mainFrame()) {
    if (navigation.ownNavigation(page)) return undefined;
    return background ? `a background tab navigated to ${url}` : `navigated to ${url}`;
  }
  const name = frame.name();
  return `frame${name === '' ? '' : ` "${name}"`} loaded ${url}`;
}

/** Where a console message was logged from, 1-based, when the browser says. */
function consoleLocation(message: ConsoleMessage): LogLocation | undefined {
  const { url, line, column } = message.location();
  if (url === '') return undefined;
  return { url, ...(line >= 0 ? { line: line + 1 } : {}), ...(column >= 0 ? { column: column + 1 } : {}) };
}

/** A browser's own request for a site icon the app never served: noise on every page of most apps. */
function isMissingFavicon(response: Response): boolean {
  return response.status() === 404 && new URL(response.url()).pathname === '/favicon.ico';
}
