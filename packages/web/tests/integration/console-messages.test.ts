/**
 * Tests the console messages and uncaught errors the web engine reports to
 * core as `console` and `pageError` events in a real browser, which
 * `app.logs` and `app.errors` read.
 *
 * Each event has its level, its text, where it was logged from (1-based),
 * and the parts of an error. On a persistent browser, nothing from before
 * the handle opened, and nothing from another tab it had open, is
 * reported. Firefox and WebKit run where Playwright's builds are installed.
 */

import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, firefox, webkit, type Page } from 'playwright-core';
import type { EngineEvent } from '@e2e-dev/core/engine';
import { web, type Browser, type BrowserName, type WebOptions } from '../../src/index.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { appAt, browserOf, openHandle, startWorker } from '../helpers/harness.ts';

type LogEvent = Extract<EngineEvent, { type: 'console' | 'pageError' }>;

const TIMEOUTS = { action: 30_000, assertion: 5_000, test: 30_000 };

const extraBrowsers: readonly { name: BrowserName; installed: boolean }[] = [
  { name: 'firefox', installed: existsSync(firefox.executablePath()) },
  { name: 'webkit', installed: existsSync(webkit.executablePath()) },
];

/** The console messages and uncaught errors among what a handle reported. */
function logsOf(events: readonly EngineEvent[]): LogEvent[] {
  return events.filter((event): event is LogEvent => event.type === 'console' || event.type === 'pageError');
}

/** The console messages among `entries`. */
function consoleOf(entries: readonly LogEvent[]): Extract<LogEvent, { type: 'console' }>[] {
  return entries.filter((entry): entry is Extract<LogEvent, { type: 'console' }> => entry.type === 'console');
}

/** The uncaught errors among `entries`. */
function errorsOf(entries: readonly LogEvent[]): Extract<LogEvent, { type: 'pageError' }>[] {
  return entries.filter((entry): entry is Extract<LogEvent, { type: 'pageError' }> => entry.type === 'pageError');
}

/** The text of each console message among `entries`, sorted. */
function texts(entries: readonly LogEvent[]): string[] {
  return consoleOf(entries).map((entry) => entry.text).toSorted();
}

/** The message of each uncaught error among `entries`, sorted. */
function messages(entries: readonly LogEvent[]): string[] {
  return errorsOf(entries).map((entry) => entry.error?.message ?? '').toSorted();
}

describe('console messages and uncaught errors', () => {
  let app: FixtureApp;
  let handle: PlaywrightSurface | undefined;
  let browser: Browser;
  let remote: RemoteChrome | undefined;
  let events: EngineEvent[] = [];
  /** The console messages and errors the open handle reported so far. */
  const entries = (): LogEvent[] => logsOf(events);

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app.close();
  });

  /** Starts a worker of `web(options)`, opens a handle that keeps what it reports in `events`, and gets its `browser`. */
  async function start(options: WebOptions = {}): Promise<PlaywrightSurface> {
    const { worker } = await startWorker(web(options), { app: appAt(app.url) });
    const opened = await openHandle(worker);
    handle = opened.handle;
    events = opened.events;
    browser = browserOf(opened.handle, [], TIMEOUTS);
    return opened.handle;
  }

  /** Opens a handle on a remote Chrome whose own tab first ran `prepare`. */
  async function startPersistent(prepare: (tab: Page) => Promise<void>, options: WebOptions = {}): Promise<PlaywrightSurface> {
    const chrome = await launchRemoteChrome();
    remote = chrome;
    const host = await chromium.connectOverCDP(chrome.endpoint);
    await prepare(host.contexts()[0]!.pages()[0]!);
    await host.close();
    return await start({ ...options, connect: { cdpEndpoint: () => chrome.endpoint, reconnectEndpoint: () => chrome.endpoint } });
  }

  afterEach(async () => {
    const opened = handle;
    const chrome = remote;
    handle = undefined;
    remote = undefined;
    try {
      await opened?.worker.dispose({ signal: AbortSignal.timeout(30_000) });
    } finally {
      if (chrome !== undefined) await closeRemoteChrome(chrome);
    }
  });

  it('declares logs and errors', async () => {
    const started = await start();

    expect(started.logs).toBe(true);
    expect(started.errors).toBe(true);
  });

  it('reports each console message with its level, its text, and where it was logged from', async () => {
    await start();
    await browser.goto('/console');
    const at = (line: number) => ({ url: `${app.url}/console`, line, column: 9 });

    await expect.poll(() => consoleOf(entries())).toHaveLength(7);
    expect(consoleOf(entries())).toEqual([
      { type: 'console', level: 'info', text: 'ready', location: at(5) },
      { type: 'console', level: 'info', text: 'note', location: at(6) },
      { type: 'console', level: 'warning', text: 'slow', location: at(7) },
      { type: 'console', level: 'error', text: 'broken 42', location: at(8) },
      { type: 'console', level: 'debug', text: 'details', location: at(9) },
      { type: 'console', level: 'error', text: 'checked', location: at(10) },
      { type: 'console', level: 'info', text: '[row]', location: at(11) },
    ]);
  });

  it('reports thrown errors and unhandled rejections with their name, message, and stack', async () => {
    await start();
    await browser.goto('/page-errors');

    await expect.poll(() => messages(entries())).toEqual(['rejected', 'thrown']);
    for (const entry of errorsOf(entries())) {
      const name = entry.error?.message === 'thrown' ? 'TypeError' : 'Error';
      expect(entry).toEqual({ type: 'pageError', error: expect.anything() });
      expect(entry.error).toEqual({ name, message: entry.error?.message, stack: expect.stringContaining(`${name}: ${entry.error?.message}`) });
    }
  });

  it('reports thrown and rejected non-Error values split at the first colon, with an empty stack in Chromium', async () => {
    await start();
    await browser.goto('/thrown-values');

    await expect.poll(() => messages(entries())).toEqual(['500', '7', 'plain']);
    expect(errorsOf(entries()).map((entry) => entry.error)).toEqual(expect.arrayContaining([
      { name: 'Request failed', message: '500', stack: '' },
      { name: '', message: '7', stack: '' },
      { name: '', message: 'plain', stack: '' },
    ]));
  });

  it('reports an empty rejection with a line of its own and an app\'s own "Failed to load resource" message', async () => {
    await start();
    await browser.goto('/');
    await browser.evaluate(() => {
      console.error('Failed to load resource: invoice');
      setTimeout(() => { void Promise.reject(''); });
      return null;
    });

    await expect.poll(() => errorsOf(entries())).toHaveLength(1);
    expect(errorsOf(entries())[0]).toMatchObject({ error: { name: '', message: '', stack: '' } });
    expect(texts(entries())).toEqual(['Failed to load resource: invoice']);
  });

  it('reports nothing from before the attempt on a persistent browser while reporting init script entries', async () => {
    await startPersistent(async (tab) => {
      await tab.goto(`${app.url}/page-errors`);
      await tab.evaluate(() => console.log('before the attempt'));
      await expect.poll(() => tab.pageErrors({ filter: 'all' })).toHaveLength(2);
    }, { initScripts: ["if (location.protocol === 'http:') { console.log('from init script'); throw new Error('from init script'); }"] });
    await browser.goto('/');
    await browser.evaluate(() => {
      console.log('after');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['after', 'from init script']);
    expect(messages(entries())).toEqual(['from init script']);
  });

  it('reports nothing the persistent tab\'s document logs or throws until it leaves', async () => {
    await startPersistent(async (tab) => {
      await tab.goto(`${app.url}/console-ticks`);
      await expect.poll(() => tab.pageErrors({ filter: 'all' })).not.toHaveLength(0);
    });
    await browser.goto('/');
    await browser.evaluate(() => {
      console.log('after');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['after']);
    expect(messages(entries())).toEqual([]);
  });

  it('reports nothing from another tab the persistent browser had open, across a reconnect too', async () => {
    // Both tabs tick, since the browser does not say which of them it lists first, the one the attempt takes.
    await startPersistent(async (tab) => {
      const other = await tab.context().newPage();
      for (const each of [tab, other]) {
        await each.goto(`${app.url}/console-ticks`);
        await expect.poll(() => each.pageErrors({ filter: 'all' })).not.toHaveLength(0);
      }
    });
    await browser.goto('/');
    await browser.evaluate(() => {
      console.log('after');
      return null;
    });
    await expect.poll(() => texts(entries())).toEqual(['after']);

    await handle!.requireContext().browser()!.close();
    await browser.evaluate(() => {
      console.log('reconnected');
      return null;
    });

    await expect.poll(() => texts(entries())).toEqual(['after', 'reconnected']);
    expect(messages(entries())).toEqual([]);
    expect(handle!.requireContext().pages().map((page) => new URL(page.url()).pathname).toSorted()).toEqual(['/', '/console-ticks']);
  });
});

describe.each(extraBrowsers)('console messages and uncaught errors in $name', ({ name, installed }) => {
  let app: FixtureApp;
  let handle: PlaywrightSurface;
  let browser: Browser;
  let events: EngineEvent[];

  beforeAll(async () => {
    if (!installed) return;
    app = await startFixtureApp();
    const { worker } = await startWorker(web({ browser: name }), { app: appAt(app.url) });
    ({ handle, events } = await openHandle(worker));
    browser = browserOf(handle, [], TIMEOUTS);
  });

  afterAll(async () => {
    if (!installed) return;
    try {
      await handle.worker.dispose({ signal: AbortSignal.timeout(30_000) });
    } finally {
      await app.close();
    }
  });

  it.skipIf(!installed)('reports each console message with its level and location, and each thrown error and rejection', async () => {
    await browser.goto('/console');
    await browser.goto('/page-errors');
    const entries = (): LogEvent[] => logsOf(events);

    await expect.poll(() => errorsOf(entries())).toHaveLength(2);
    expect(consoleOf(entries()).map((entry) => [entry.level, entry.text])).toEqual(expect.arrayContaining([
      ['info', 'ready'],
      ['warning', 'slow'],
      ['error', 'broken 42'],
      ['debug', 'details'],
    ]));
    expect(consoleOf(entries()).find((entry) => entry.text === 'ready')?.location).toMatchObject({ url: `${app.url}/console`, line: 5 });
    expect(errorsOf(entries()).map((entry) => [entry.error?.name, entry.error?.message]).toSorted()).toEqual(name === 'webkit'
      ? [['TypeError', 'thrown'], ['Unhandled Promise Rejection', 'Error: rejected']]
      : [['Error', 'rejected'], ['TypeError', 'thrown']]);
  });
});
