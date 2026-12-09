/**
 * What the page did on its own during an attempt: for the harness's app log,
 * console output, exceptions nothing caught, requests that failed, and
 * responses with an error status; apart from it, where the page went (a
 * navigation, a new tab, a frame loading). These are the first things to
 * read when a step fails because the app broke rather than the test.
 */

import type { BrowserContext, ConsoleMessage, Frame, Page, Request, Response } from 'playwright-core';
import type { AppLogEntry } from '@e2e-dev/core/engine';

/** The level of each console message type that is not `info`, which the rest (`log`, `dir`, `table`, ...) are. */
const CONSOLE_LEVELS: Readonly<Record<string, AppLogEntry['level']>> = {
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
 * Console messages, and apart from them uncaught errors, a page that may yet
 * join the tabs holds: past the limit, the oldest message goes, or the
 * oldest error after the first few, which `failOnAppError` quotes.
 */
const HELD_LOG_LIMIT = 500;
const KEPT_FIRST_ERRORS = 3;

/** Documents that are no place the app went: a fresh tab, an inline frame. */
const NO_PLACE = new Set(['about:blank', 'about:srcdoc']);

/** Where the app log tells where the page went, and what it asks the engine to tell its navigations from the app's. */
export interface NavigationLog {
  /** Takes one line saying where the page went. */
  readonly navigated: (line: string) => void;
  /** Whether the engine is navigating the tab `page` is open in, shown or not: the step that asked for it already tells it. */
  readonly ownNavigation: (page: Page) => boolean;
  /** The tab the attempt shows; every other page is a tab in the background. */
  readonly testPage: () => Page | undefined;
  /**
   * Hands `deliver` the screen of the tab `page` is or was, which its console
   * messages and errors name, once known; never for a page that is no part
   * of the attempt. `error` tells an uncaught error from a console message.
   */
  readonly withScreen: (page: Page, deliver: (screen: PageScreen | undefined) => void, error: boolean) => void;
}

/**
 * Which screen each page's console messages and errors name. What a page
 * logs before it joins the tabs waits until it joins, is known not to, or
 * closes. A tab a persistent browser had open beside its own is no part of
 * the attempt, and what it logs is dropped.
 */
export class PageLogTracker {
  /** The screen of each page that was one of the attempt's tabs, kept after the tab closes. */
  private readonly screens = new WeakMap<Page, PageScreen>();
  /** What each held page logged, until it joins, is known not to, or closes. */
  private readonly held = new WeakMap<Page, { readonly error: boolean; readonly deliver: (screen: PageScreen | undefined) => void }[]>();
  /** Tabs a persistent browser had open beside its own. */
  private readonly foreign = new WeakSet<Page>();
  /** The targets of those tabs, which a reconnect finds them by. */
  private readonly foreignTargets = new Set<string>();

  /**
   * Hands `deliver` the screen of the tab `page` is or was: at once for a
   * tab, and for a held page once it joins, is known not to, or closes.
   * Undefined for a page that never joined; never called for a foreign tab.
   */
  withScreen(page: Page, deliver: (screen: PageScreen | undefined) => void, error: boolean): void {
    const held = this.held.get(page);
    if (held !== undefined) {
      held.push({ error, deliver });

      const same = held.filter((each) => each.error === error);
      if (same.length > HELD_LOG_LIMIT) {
        const dropped = same[error ? KEPT_FIRST_ERRORS : 0];
        if (dropped !== undefined) held.splice(held.indexOf(dropped), 1);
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

  /** After a reconnect, `to` is the page of the tab that was on `from`. */
  remap(from: Page, to: Page): void {
    const screen = this.screens.get(from);
    if (screen !== undefined) this.screens.set(to, screen);
  }

  /** After a reconnect has remapped the tabs: hands on what `page` held, or drops it for a foreign tab. */
  reconnected(page: Page, targetId: string): void {
    if (!this.foreignTargets.has(targetId)) {
      this.release(page);
      return;
    }
    this.foreign.add(page);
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

/** Reports the context's console output, uncaught exceptions, failed requests, and navigations to `log`, from now on. */
export function installAppLog(context: BrowserContext, log: (entry: AppLogEntry) => void, navigation: NavigationLog): void {
  const report = (entry: AppLogEntry): void => {
    try {
      log(entry);
    } catch {
      // The harness's sink never fails a page event.
    }
  };
  const went = (line: string): void => {
    try {
      navigation.navigated(line);
    } catch {
      // The harness's sink never fails a page event.
    }
  };
  /** Reports an entry from `page` with its screen's `screenId` and `firstScreen`; none for a service worker's, or a page that never joined the tabs. */
  const reportFrom = (page: Page | null, entry: AppLogEntry): void => {
    if (page === null) {
      report(entry);
      return;
    }
    navigation.withScreen(
      page,
      (known) => {
        report(known === undefined ? entry : { ...entry, screenId: known.id, ...(known.first ? { firstScreen: true } : {}) });
      },
      entry.source === 'error',
    );
  };
  context.on('console', (message) => {
    const text = message.text();
    if (text.trim() === '' || (text.startsWith(LOAD_ECHO) && message.args().length === 0)) return;
    const location = consoleLocation(message);
    reportFrom(message.page(), {
      source: 'console',
      level: CONSOLE_LEVELS[message.type()] ?? 'info',
      text,
      ...(location === undefined ? {} : { location }),
    });
  });
  context.on('weberror', (webError) => {
    const { name, message, stack = '' } = webError.error();
    reportFrom(webError.page(), { source: 'error', level: 'error', error: { name, message, stack } });
  });
  context.on('requestfailed', (request) => {
    const failure = request.failure()?.errorText ?? 'failed';
    if (isCancelled(failure)) return;
    report({ source: 'network', level: 'error', text: `${requestLine(request)} ${failure}` });
  });
  context.on('response', (response) => {
    const status = response.status();
    if (status < 400 || isMissingFavicon(response)) return;
    report({ source: 'network', level: status >= 500 ? 'error' : 'warning', text: responseLine(response) });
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
function consoleLocation(message: ConsoleMessage): AppLogEntry['location'] {
  const { url, line, column } = message.location();
  if (url === '') return undefined;
  return { url, ...(line >= 0 ? { line: line + 1 } : {}), ...(column >= 0 ? { column: column + 1 } : {}) };
}

/** A browser's own request for a site icon the app never served: noise on every page of most apps. */
function isMissingFavicon(response: Response): boolean {
  return response.status() === 404 && new URL(response.url()).pathname === '/favicon.ico';
}

/** `GET https://app.test/api/todos`: the request line a network entry starts with. */
function requestLine(request: Request): string {
  return `${request.method()} ${request.url()}`;
}

/** `GET https://app.test/api/todos 500 Internal Server Error`: the request line and the status it got. */
function responseLine(response: Response): string {
  const text = response.statusText();
  return `${requestLine(response.request())} ${response.status()}${text === '' ? '' : ` ${text}`}`;
}
