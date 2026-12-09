/**
 * Tests the console messages and uncaught errors the web engine reports to
 * the harness's app log in a real browser, which `app.logs`, `app.errors`,
 * and each screen's `logs` and `errors` read.
 *
 * Each entry has its level, its text, where it was logged from (1-based),
 * the parts of an error, and the tab it came from, frames and dedicated
 * workers included. On a persistent browser's first tab, entries from
 * before the attempt are not reported. Firefox and WebKit run where
 * Playwright's builds are installed.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, firefox, webkit, type Page } from 'playwright-core';
import type { AppLogEntry, EngineCleanupContext, EngineFixtureContext, EngineHandle, OperationContext } from '@e2e-dev/core/engine';
import { surfaceOf, web, type Browser, type BrowserName, type WebOptions, type WebScreen } from '../../src/index.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { ignoreTrace, noSecrets } from '../helpers/secrets.ts';

/** An operation on the tab shown, or on the tab `screen` names. */
function operation(screen?: string): OperationContext {
  return { signal: new AbortController().signal, timeoutMs: 30_000, runId: 'run-console', attemptId: 'c1', origin: 'test', ...(screen === undefined ? {} : { screen }) };
}

function cleanup(): EngineCleanupContext {
  return { signal: new AbortController().signal, timeoutMs: 30_000 };
}

const extraBrowsers: readonly { name: BrowserName; installed: boolean }[] = [
  { name: 'firefox', installed: existsSync(firefox.executablePath()) },
  { name: 'webkit', installed: existsSync(webkit.executablePath()) },
];

/** The fixture context the harness gives a factory, with every operation naming `screen`. */
function fixtureContext(app: FixtureApp, screen?: string): EngineFixtureContext {
  return {
    operation: () => operation(screen),
    signal: new AbortController().signal,
    app: { resolveUrl: (url: string) => new URL(url, app.url).href },
    timeouts: { test: 30_000, action: 5_000, assertion: 5_000 },
    expectable: (target: object) => target,
    fixture: (_name: string, target: object) => target,
  } as unknown as EngineFixtureContext;
}

/** The console messages among `entries`. */
function consoleOf(entries: readonly AppLogEntry[]): AppLogEntry[] {
  return entries.filter((entry) => entry.source === 'console');
}

/** The uncaught errors among `entries`. */
function errorsOf(entries: readonly AppLogEntry[]): AppLogEntry[] {
  return entries.filter((entry) => entry.source === 'error');
}

/** The text of each console message among `entries`, sorted. */
function texts(entries: readonly AppLogEntry[]): string[] {
  return consoleOf(entries).map((entry) => entry.text ?? '').toSorted();
}

/** The message of each uncaught error among `entries`, sorted. */
function messages(entries: readonly AppLogEntry[]): string[] {
  return errorsOf(entries).map((entry) => entry.error?.message ?? '').toSorted();
}

describe('console messages and uncaught errors', () => {
  let app: FixtureApp;
  let artifactsDir: string;
  let engine: EngineHandle | undefined;
  let browser: Browser;
  let remote: RemoteChrome | undefined;
  let entries: AppLogEntry[];

  beforeAll(async () => {
    app = await startFixtureApp();
    artifactsDir = mkdtempSync(path.join(tmpdir(), 'e2e-console-'));
  });

  afterAll(async () => {
    await app.close();
    rmSync(artifactsDir, { recursive: true, force: true });
  });

  /** Creates an engine with `options`, starts an attempt that keeps its console messages and errors in `entries`, and gets its `browser` fixture. */
  async function start(options: WebOptions = {}): Promise<EngineHandle> {
    const started = web(options);
    engine = started;
    entries = [];
    await started.init!({
      runId: 'run-console', targetName: 'web', projectRoot: process.cwd(),
      app: { site: '127.0.0.1' }, env: {}, headed: false,
      workerSlot: 0, log: () => undefined, signal: new AbortController().signal,
    });
    await started.startAttempt!({
      attemptId: 'c1', artifactsDir, signal: new AbortController().signal, resolveSecret: noSecrets, ...ignoreTrace,
      appLog: (entry) => { if (entry.source === 'console' || entry.source === 'error') entries.push(entry); },
    });
    browser = started.fixtures!['browser']!(fixtureContext(app)) as Browser;
    return started;
  }

  /** The members of the screen `id` names, as the harness copies them onto it. */
  function screenOf(started: EngineHandle, id: string): Pick<WebScreen, 'goto'> {
    return started.members!.screen!(fixtureContext(app, id)) as Pick<WebScreen, 'goto'>;
  }

  /** Starts a persistent attempt on a remote Chrome whose own tab first ran `prepare`. */
  async function startPersistent(prepare: (tab: Page) => Promise<void>, options: WebOptions = {}): Promise<void> {
    const chrome = await launchRemoteChrome();
    remote = chrome;
    const host = await chromium.connectOverCDP(chrome.endpoint);
    await prepare(host.contexts()[0]!.pages()[0]!);
    await host.close();
    await start({ ...options, connect: { cdpEndpoint: () => chrome.endpoint, reconnectEndpoint: () => chrome.endpoint } });
  }

  afterEach(async () => {
    const started = engine;
    const chrome = remote;
    engine = undefined;
    remote = undefined;
    try {
      if (started !== undefined) {
        try {
          await started.endAttempt!(cleanup());
        } finally {
          await started.dispose!(cleanup());
        }
      }
    } finally {
      if (chrome !== undefined) await closeRemoteChrome(chrome);
    }
  });

  it('declares logs and errors', () => {
    const started = web();

    expect(started.logs).toBe(true);
    expect(started.errors).toBe(true);
  });

  it('reports each console message with its level, its text, and where it was logged from', async () => {
    const started = await start();
    await browser.goto('/console');
    const [first] = await started.screens!.list(operation());
    const at = (line: number) => ({ url: `${app.url}/console`, line, column: 9 });

    await expect.poll(() => consoleOf(entries)).toHaveLength(7);
    expect(consoleOf(entries)).toEqual([
      { source: 'console', level: 'info', text: 'ready', screenId: first!.id, firstScreen: true, location: at(5) },
      { source: 'console', level: 'info', text: 'note', screenId: first!.id, firstScreen: true, location: at(6) },
      { source: 'console', level: 'warning', text: 'slow', screenId: first!.id, firstScreen: true, location: at(7) },
      { source: 'console', level: 'error', text: 'broken 42', screenId: first!.id, firstScreen: true, location: at(8) },
      { source: 'console', level: 'debug', text: 'details', screenId: first!.id, firstScreen: true, location: at(9) },
      { source: 'console', level: 'error', text: 'checked', screenId: first!.id, firstScreen: true, location: at(10) },
      { source: 'console', level: 'info', text: '[row]', screenId: first!.id, firstScreen: true, location: at(11) },
    ]);
  });

  it('reports thrown errors and unhandled rejections with their name, message, and stack', async () => {
    const started = await start();
    await browser.goto('/page-errors');
    const [first] = await started.screens!.list(operation());

    await expect.poll(() => messages(entries)).toEqual(['rejected', 'thrown']);
    for (const entry of errorsOf(entries)) {
      const name = entry.error?.message === 'thrown' ? 'TypeError' : 'Error';
      expect(entry).toEqual({ source: 'error', level: 'error', screenId: first!.id, firstScreen: true, error: expect.anything() });
      expect(entry.error).toEqual({ name, message: entry.error?.message, stack: expect.stringContaining(`${name}: ${entry.error?.message}`) });
    }
  });

  it('reports thrown and rejected non-Error values split at the first colon, with an empty stack in Chromium', async () => {
    await start();
    await browser.goto('/thrown-values');

    await expect.poll(() => messages(entries)).toEqual(['500', '7', 'plain']);
    expect(errorsOf(entries).map((entry) => entry.error)).toEqual(expect.arrayContaining([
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

    await expect.poll(() => errorsOf(entries)).toHaveLength(1);
    expect(errorsOf(entries)[0]).toMatchObject({ error: { name: '', message: '', stack: '' } });
    expect(texts(entries)).toEqual(['Failed to load resource: invoice']);
  });

  it('names the screen of the entries a page logs before it joins the tabs', async () => {
    const started = await start({ initScripts: ['console.log(`init ${location.protocol}`)'] });
    await browser.goto('/');
    const [first] = await started.screens!.list(operation());
    await browser.evaluate(() => {
      window.open('/console', '_blank');
      return null;
    });

    await expect.poll(async () => (await started.screens!.list(operation())).length).toBe(2);
    const second = (await started.screens!.list(operation()))[1]!;
    const from = (id: string) => entries.filter((entry) => entry.screenId === id);
    await expect.poll(() => texts(from(second.id))).toEqual(expect.arrayContaining(['[row]', 'broken 42', 'checked', 'details', 'note', 'ready', 'slow']));
    expect(texts(from(first!.id))).toEqual(['init about:', 'init http:']);
    expect(from(first!.id).every((entry) => entry.firstScreen === true)).toBe(true);
    expect(entries.filter((entry) => entry.screenId === undefined)).toEqual([]);
  });

  it('reports the messages and errors of the tab\'s frames and dedicated workers as the tab\'s', async () => {
    const started = await start();
    await browser.goto('/nested-console');
    const [first] = await started.screens!.list(operation());

    await expect.poll(() => texts(entries)).toEqual(['from frame', 'from worker']);
    await expect.poll(() => messages(entries)).toEqual(['frame error', 'worker error']);
    expect(entries.map((entry) => [entry.screenId, entry.firstScreen])).toEqual(entries.map(() => [first!.id, true]));
  });

  it('names a background tab as the screen of its entries, never as the first', async () => {
    const started = await start();
    await browser.goto('/');
    const [first] = await started.screens!.list(operation());
    const second = await started.screens!.open!(operation());
    const screen = screenOf(started, second.id);

    await screen.goto('/console');
    await screen.goto('/page-errors');
    await browser.goto('/nested-console');

    await expect.poll(() => entries).toHaveLength(13);
    const from = (id: string) => entries.filter((entry) => entry.screenId === id);
    expect(texts(from(second.id))).toEqual(['[row]', 'broken 42', 'checked', 'details', 'note', 'ready', 'slow']);
    expect(messages(from(second.id))).toEqual(['rejected', 'thrown']);
    expect(from(second.id).some((entry) => entry.firstScreen !== undefined)).toBe(false);
    expect(texts(from(first!.id))).toEqual(['from frame', 'from worker']);
    expect(from(first!.id).every((entry) => entry.firstScreen === true)).toBe(true);
    expect((await started.screens!.list(operation())).map((listed) => listed.active)).toEqual([true, false]);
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

    await expect.poll(() => texts(entries)).toEqual(['after', 'from init script']);
    expect(messages(entries)).toEqual(['from init script']);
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

    await expect.poll(() => texts(entries)).toEqual(['after']);
    expect(messages(entries)).toEqual([]);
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
    await expect.poll(() => texts(entries)).toEqual(['after']);

    await surfaceOf(engine!)!.context().browser()!.close();
    await browser.evaluate(() => {
      console.log('reconnected');
      return null;
    });

    await expect.poll(() => texts(entries)).toEqual(['after', 'reconnected']);
    expect(messages(entries)).toEqual([]);
    expect(surfaceOf(engine!)!.context().pages().map((page) => new URL(page.url()).pathname).toSorted()).toEqual(['/', '/console-ticks']);
  });

  it('names the tab\'s screen on every entry it logs while the engine reconnects', async () => {
    await startPersistent(async () => undefined);
    await browser.goto('/console-ticks');
    const [first] = await engine!.screens!.list(operation());
    await expect.poll(() => entries.length).toBeGreaterThan(0);

    await surfaceOf(engine!)!.context().browser()!.close();
    const reconnected = entries.length;
    await browser.evaluate(() => null);

    await expect.poll(() => entries.length).toBeGreaterThan(reconnected + 10);
    expect(entries.filter((entry) => entry.screenId !== first!.id || entry.firstScreen !== true)).toEqual([]);
  });
});

describe.each(extraBrowsers)('console messages and uncaught errors in $name', ({ name, installed }) => {
  let app: FixtureApp;
  let artifactsDir: string;
  let engine: EngineHandle;
  let browser: Browser;
  const entries: AppLogEntry[] = [];

  beforeAll(async () => {
    if (!installed) return;
    app = await startFixtureApp();
    artifactsDir = mkdtempSync(path.join(tmpdir(), 'e2e-console-'));
    engine = web({ browser: name });
    await engine.init!({
      runId: 'run-console', targetName: 'web', projectRoot: process.cwd(),
      app: { site: '127.0.0.1' }, env: {}, headed: false,
      workerSlot: 0, log: () => undefined, signal: new AbortController().signal,
    });
    await engine.startAttempt!({
      attemptId: 'c1', artifactsDir, signal: new AbortController().signal, resolveSecret: noSecrets, ...ignoreTrace,
      appLog: (entry) => { if (entry.source === 'console' || entry.source === 'error') entries.push(entry); },
    });
    browser = engine.fixtures!['browser']!(fixtureContext(app)) as Browser;
  });

  afterAll(async () => {
    if (!installed) return;
    try {
      await engine.endAttempt!(cleanup());
    } finally {
      await engine.dispose!(cleanup());
      await app.close();
      rmSync(artifactsDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!installed)('reports each console message with its level and location, and each thrown error and rejection', async () => {
    await browser.goto('/console');
    await browser.goto('/page-errors');
    const [first] = await engine.screens!.list(operation());

    await expect.poll(() => messages(entries)).toEqual(['rejected', 'thrown']);
    expect(consoleOf(entries).map((entry) => [entry.level, entry.text])).toEqual(expect.arrayContaining([
      ['info', 'ready'],
      ['warning', 'slow'],
      ['error', 'broken 42'],
      ['debug', 'details'],
    ]));
    expect(consoleOf(entries).find((entry) => entry.text === 'ready')?.location).toMatchObject({ url: `${app.url}/console`, line: 5 });
    expect(errorsOf(entries).map((entry) => [entry.error?.name, entry.error?.message]).toSorted()).toEqual([
      ['Error', 'rejected'],
      ['TypeError', 'thrown'],
    ]);
    expect(entries.every((entry) => entry.screenId === first!.id && entry.firstScreen === true)).toBe(true);
  });
});
