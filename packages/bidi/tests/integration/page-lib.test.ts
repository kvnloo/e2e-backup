/**
 * The page library kept in each document, on the engine's pinned Chromium
 * and Firefox: a call answers from the document its context shows, through
 * navigations and frames, and the page finds nothing of the library on its
 * own global.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureBrowser } from '../../src/install/index.ts';
import { launchBrowser, type LaunchedBrowser } from '../../src/launch/launch.ts';
import { installPreloadScripts, pageCall, pageCallInRealm } from '../../src/page-lib.ts';

const page = (html: string): string => `data:text/html,${encodeURIComponent(html)}`;

/** A page as tall as `height`, with a frame whose own document is a tenth of that. */
const tall = (height: number): string => page(`<!doctype html><body style="margin:0"><div style="height:${height}px"></div><iframe style="position:absolute;top:0;left:0;border:0" srcdoc="<body style='margin:0'><div style='height:${height / 10}px'></div>"></iframe>`);

describe.each(['chromium', 'firefox'] as const)('the page library on %s', (name) => {
  let browser: LaunchedBrowser;
  let context: string;

  beforeAll(async () => {
    const signal = AbortSignal.timeout(300_000);
    const executable = await ensureBrowser(name, false, { env: process.env, log: (line) => console.log(line), signal });
    browser = await launchBrowser({ browser: name, executable, headed: false, args: [], env: process.env, timeoutMs: 60_000, signal });
    const { userContext } = await browser.connection.send('browser.createUserContext', {});
    await installPreloadScripts(browser.connection, userContext);
    ({ context } = await browser.connection.send('browsingContext.create', { type: 'tab', userContext }));
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
  });

  /** Evaluates `expression` in the context's document, as page script would. */
  async function evaluate(expression: string, target = context): Promise<unknown> {
    const answer = await browser.connection.send('script.evaluate', { expression: `JSON.stringify(${expression})`, target: { context: target }, awaitPromise: true, resultOwnership: 'none' });
    if (answer.type !== 'success' || answer.result.type !== 'string') throw new Error(`the page could not evaluate ${expression}`);
    // oxlint-disable-next-line e2e/no-unchecked-json -- the test's own expression
    return JSON.parse(answer.result.value);
  }

  /** The only frame of the tab. */
  async function frameOf(): Promise<string> {
    const { contexts } = await browser.connection.send('browsingContext.getTree', { root: context });
    const frame = contexts[0]?.children?.[0]?.context;
    if (frame === undefined) throw new Error('the page has no frame');
    return frame;
  }

  it('answers from the document a navigation put in place of the one the library was kept in', async () => {
    await browser.connection.send('browsingContext.navigate', { context, url: tall(3000), wait: 'complete' });
    const first = await pageCallInRealm(browser.connection, context, 'metrics');
    expect(first.value.pageHeight).toBe(3000);
    await browser.connection.send('browsingContext.navigate', { context, url: tall(5000), wait: 'complete' });
    const second = await pageCallInRealm(browser.connection, context, 'metrics');
    expect(second.value.pageHeight).toBe(5000);
    expect(second.realm).not.toBe(first.realm);
    // A frame keeps a library of its own, and its document answers for it.
    expect((await pageCall(browser.connection, await frameOf(), 'metrics')).pageHeight).toBe(500);
    expect((await pageCall(browser.connection, context, 'metrics')).pageHeight).toBe(5000);
  });

  it('keeps answering from the same document after the page rewrote it in place', async () => {
    await browser.connection.send('browsingContext.navigate', { context, url: tall(3000), wait: 'complete' });
    expect((await pageCall(browser.connection, context, 'metrics')).pageHeight).toBe(3000);
    await evaluate(`(() => { history.pushState(null, '', '#moved'); document.open(); document.write('<body style="margin:0"><div style="height:4000px"></div>'); document.close(); return true; })()`);
    expect((await pageCall(browser.connection, context, 'metrics')).pageHeight).toBe(4000);
  });

  it('leaves nothing of the library on the page global, and the page replacing its globals changes no answer', async () => {
    await browser.connection.send('browsingContext.navigate', { context, url: tall(3000), wait: 'complete' });
    const own = 'Object.getOwnPropertyNames(globalThis).concat(Object.getOwnPropertySymbols(globalThis).map(String)).sort()';
    const before = await evaluate(own);
    await pageCall(browser.connection, context, 'metrics');
    expect(await evaluate(own)).toEqual(before);
    // `JSON.stringify` around the expression is read before the expression runs.
    await evaluate('(() => { globalThis.JSON = null; globalThis.Object = null; globalThis.Math = null; return true; })()');
    expect((await pageCall(browser.connection, context, 'metrics')).pageHeight).toBe(3000);
  });
});
