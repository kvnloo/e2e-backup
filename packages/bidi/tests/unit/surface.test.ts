import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineStepFactory } from '@e2e-dev/core/engine';
import { createBrowser } from '../../src/browser.ts';
import { bidi } from '../../src/engine.ts';
import { launchBrowser } from '../../src/launch/launch.ts';
import type { BidiSurface } from '../../src/surface.ts';
import { cleanup, deferred, fakeBrowser, listening, operation, signal, started, startedWorker, type Answer, type Heard } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
  vi.unstubAllEnvs();
});

/** A top-level context the browser reports created or destroyed. */
const topLevel = (context: string, userContext: string, url = 'about:blank') => ({ context, parent: null, url, userContext, children: null, clientWindow: 'w', originalOpener: null });

describe('BidiSurface handles', () => {
  it('leaves the next handle alone when a clear outlived its budget', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const surface = await worker.open(listening());
    const removal = deferred<Answer>();
    fake.answers.set('browser.removeUserContext', () => removal.promise);
    await expect(surface.reset(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.answers.delete('browser.removeUserContext');
    await surface.dispose(cleanup);
    const next = await worker.open(listening());
    const shown = next.shownTab()!.context;
    removal.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The clear's continuation opened nothing: the next handle's context and tab stand.
    expect(fake.calls('browser.createUserContext')).toHaveLength(2);
    expect(next.shownTab()!.context).toBe(shown);
    expect(next.openTabs().map((tab) => tab.context)).toEqual([shown]);
  });

  it('removes the user context a clear created after its handle closed', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const surface = await worker.open(listening());
    const created = deferred<Answer>();
    fake.answers.set('browser.createUserContext', () => created.promise);
    await expect(surface.reset(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.answers.delete('browser.createUserContext');
    await surface.dispose(cleanup);
    const next = await worker.open(listening());
    const shown = next.shownTab()!.context;
    created.resolve({ result: { userContext: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toContain('late'));
    // The clear's context got no preload, no tab, and did not replace the open handle's.
    expect(fake.calls('script.addPreloadScript').map((each) => each.params['userContexts'])).not.toContainEqual(['late']);
    expect(fake.calls('browsingContext.create').map((each) => each.params['userContext'])).not.toContain('late');
    expect(next.shownTab()!.context).toBe(shown);
  });

  it('forgets the tabs it opened once they closed or the handle closed', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const own = (surface as unknown as { ownContexts: Set<string> }).ownContexts;
    await surface.openTab(operation());
    fake.emit('browsingContext.contextDestroyed', topLevel('tab3', 'uc1'));
    expect([...own]).toEqual(['tab2']);
    await surface.dispose(cleanup);
    expect(own.size).toBe(0);
  });

  it('asks again at the next teardown for a user context the browser did not remove', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    fake.answers.set('browser.removeUserContext', () => ({ error: 'unknown error' }));
    await (await worker.open(listening())).dispose(cleanup);
    fake.answers.delete('browser.removeUserContext');
    await (await worker.open(listening())).dispose(cleanup);
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc3']);
    await (await worker.open(listening())).dispose(cleanup);
    // Confirmed gone, it is not asked for again.
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc3', 'uc5']);
  });

  it('adopts no popup that closed while the engine opened a tab', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));
    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc1'));
    fake.emit('browsingContext.contextDestroyed', topLevel('popup', 'uc1'));
    created.resolve({ result: { context: 'mine' } });
    await opening;
    expect(surface.openTabs().map((tab) => tab.context)).toEqual(['tab2', 'mine']);
  });

  it('runs two handles side by side on one browser, each with its own user context, tabs, and events', async () => {
    const fake = fakeBrowser();
    const worker = await startedWorker(fake);
    const heardFirst: Heard = { events: [], errors: [] };
    const heardSecond: Heard = { events: [], errors: [] };
    const first = await worker.open(listening(heardFirst));
    const second = await worker.open(listening(heardSecond));
    expect(vi.mocked(launchBrowser)).toHaveBeenCalledTimes(1);
    expect(fake.calls('browser.createUserContext')).toHaveLength(2);
    expect(first.openTabs().map((tab) => tab.context)).toEqual(['tab2']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4']);

    // A popup goes to the handle whose user context it opened in, and nowhere else.
    fake.emit('browsingContext.contextCreated', topLevel('popup', 'uc3', 'http://app/help'));
    expect(first.openTabs().map((tab) => tab.context)).toEqual(['tab2']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4', 'popup']);
    expect(heardSecond.events).toContainEqual({ type: 'navigation', line: 'the app opened a new tab at http://app/help' });
    expect(heardFirst.events).toEqual([]);

    // Console lines and page errors go to the handle whose tab logged them.
    fake.emit('log.entryAdded', { type: 'console', level: 'warn', text: 'careful', source: { realm: 'r', context: 'tab2' }, timestamp: 0, method: 'warn', args: [] });
    fake.emit('log.entryAdded', { type: 'javascript', level: 'error', text: 'TypeError: x is undefined', source: { realm: 'r', context: 'popup' }, timestamp: 0 });
    expect(heardFirst.events).toEqual([{ type: 'console', level: 'warning', text: 'careful' }]);
    expect(heardSecond.events).toContainEqual({ type: 'pageError', text: 'TypeError: x is undefined' });

    // Closing one leaves the other running.
    await first.dispose(cleanup);
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1']);
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4', 'popup']);
    fake.emit('log.entryAdded', { type: 'console', level: 'info', text: 'still here', source: { realm: 'r', context: 'tab4' }, timestamp: 0, method: 'log', args: [] });
    expect(heardSecond.events).toContainEqual({ type: 'console', level: 'info', text: 'still here' });
  });

  it('reports a failed request and an error status to the handle whose tab sent it', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    await started(fake, {}, listening(heard));
    const request = { request: 'r1', url: 'http://app/api', method: 'GET', headers: [], cookies: [], headersSize: 0, bodySize: 0, destination: '', initiatorType: null, timings: {} };
    fake.emit('network.responseCompleted', { context: 'tab2', request, response: { status: 200, url: 'http://app/api' } });
    fake.emit('network.responseCompleted', { context: 'tab2', request, response: { status: 503, url: 'http://app/api' } });
    fake.emit('network.fetchError', { context: 'tab2', request, errorText: 'net::ERR_CONNECTION_REFUSED' });
    fake.emit('network.fetchError', { context: 'elsewhere', request, errorText: 'net::ERR_FAILED' });
    expect(heard.events).toEqual([
      { type: 'network', method: 'GET', url: 'http://app/api', status: 503 },
      { type: 'network', method: 'GET', url: 'http://app/api', error: 'net::ERR_CONNECTION_REFUSED' },
    ]);
  });

  it('reports an unhandled dialog through onError, not the next step, and flushes a running handler without throwing', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    const surface = await started(fake, {}, listening(heard));
    fake.emit('browsingContext.userPromptOpened', { context: 'tab2', handler: 'ignore', message: 'are you sure?', type: 'confirm', userContext: 'uc1' });
    await surface.flush(operation());
    expect(heard.errors).toMatchObject([{ code: 'INVALID_STATE', message: 'unhandled confirm dialog: are you sure?' }]);
    expect(fake.calls('browsingContext.handleUserPrompt').map((each) => each.params['accept'])).toEqual([false]);
    // The next step runs as it would have.
    fake.answers.set('browsingContext.getTree', () => ({ result: { contexts: [{ url: 'http://app/' }] } }));
    await expect(surface.listScreens(operation())).resolves.toHaveLength(1);

    let release: () => void = () => undefined;
    surface.onDialog(async (dialog) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw new Error(`the handler broke on ${dialog.message}`);
    });
    fake.emit('browsingContext.userPromptOpened', { context: 'tab2', handler: 'ignore', message: 'again', type: 'alert', userContext: 'uc1' });
    const flushing = surface.flush(operation());
    release();
    await expect(flushing).resolves.toBeUndefined();
    expect(heard.errors).toHaveLength(2);
    expect(String(heard.errors[1])).toMatch(/the handler broke on again/);
  });

  it('fails the viewport change, the screen list, the cookie calls, and a new tab that follow a dialog nothing answered', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const steps: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
    const browser = createBrowser(surface, steps, (url) => new URL(url, 'http://app/').href);
    // Waits for the decline, not a flush: a flush would report the failure instead of leaving it to the next step.
    const unanswered = async (message: string) => {
      const declined = fake.calls('browsingContext.handleUserPrompt').length;
      fake.emit('browsingContext.userPromptOpened', { context: 'tab2', handler: 'ignore', message, type: 'alert', userContext: 'uc1' });
      await vi.waitFor(() => expect(fake.calls('browsingContext.handleUserPrompt')).toHaveLength(declined + 1));
    };

    await unanswered('before the resize');
    const sized = fake.calls('browsingContext.setViewport').length;
    await expect(browser.setViewport({ width: 800, height: 600 })).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'unhandled alert dialog: before the resize' });
    expect(fake.calls('browsingContext.setViewport')).toHaveLength(sized);

    await unanswered('before the list');
    await expect(surface.listScreens(operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'unhandled alert dialog: before the list' });

    // The cookie calls and a new tab, each once: the step after the one it failed goes on.
    for (const [message, run, method] of [
      ['before the cookies', () => browser.cookies(), 'storage.getCookies'],
      ['before setting cookies', () => browser.setCookies([{ name: 'a', value: 'b', url: 'http://app/' }]), 'storage.setCookie'],
      ['before clearing cookies', () => browser.clearCookies(), 'storage.deleteCookies'],
      ['before the new tab', () => browser.newTab(), 'browsingContext.create'],
    ] as const) {
      await unanswered(message);
      const sent = fake.calls(method).length;
      await expect(run()).rejects.toMatchObject({ code: 'INVALID_STATE', message: `unhandled alert dialog: ${message}` });
      expect(fake.calls(method)).toHaveLength(sent);
    }
  });

  it('fails every call of a handle whose browser went away, and says so on its events', async () => {
    const fake = fakeBrowser();
    const heard: Heard = { events: [], errors: [] };
    const surface = await started(fake, {}, listening(heard));
    (fake.browser.connection as unknown as { shutDown(reason: string): void }).shutDown('the browser crashed');
    expect(heard.events).toContainEqual({ type: 'system', level: 'error', text: 'the browser went away: the browser crashed' });
    await expect(surface.openTab(operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: /the browser crashed/ });
  });
});

describe('BidiSurface tabs', () => {
  /** Closes the handle right after `newTab` made its last check, before its caller resumes. */
  function closeAfterNewTab(surface: BidiSurface): Promise<void>[] {
    const endings: Promise<void>[] = [];
    const inner = surface as unknown as { newTab: (generation?: number) => Promise<unknown> };
    const original = inner.newTab.bind(surface);
    inner.newTab = async (generation) => {
      const tab = await original(generation);
      endings.push(surface.dispose(cleanup));
      return tab;
    };
    return endings;
  }

  it('shows no tab a handle that closed while the tab opened would have owned', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const endings = closeAfterNewTab(surface);
    await expect(surface.openTab(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await Promise.all(endings);
    expect(surface.shownTab()).toBeUndefined();
    expect(() => surface.tabFor({})).toThrow(/no app page is open/);
  });

  it('shows no tab a restart opened for a handle that closed meanwhile', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const endings = closeAfterNewTab(surface);
    await expect(surface.restart(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await Promise.all(endings);
    expect(surface.shownTab()).toBeUndefined();
  });

  it('keeps the shown tab when the one being shown closes', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.openTab(operation());
    const activated = deferred<Answer>();
    fake.answers.set('browsingContext.activate', () => activated.promise);
    const switching = surface.showTab(surface.openTabs()[0]!, operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.activate')).toHaveLength(1));
    fake.emit('browsingContext.contextDestroyed', topLevel('tab2', 'uc1'));
    activated.resolve({ error: 'no such frame' });
    await expect(switching).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(surface.shownTab()!.context).toBe('tab3');
  });
});

describe('BidiSurface budgets', () => {
  /** Long enough that the first command goes out before the budget ends on a loaded machine; the stalled answer is what ends it. */
  const BUDGET_MS = 400;
  const cookie = (name: string) => ({ name, value: 'v', domain: 'localhost', path: '/' });

  it('sends no more cookies once the step timed out, and says one may have reached the browser', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.setCookie', () => stalled.promise);
    await expect(surface.setCookies([cookie('a'), cookie('b'), cookie('c')], operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('storage.setCookie');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('storage.setCookie')).toHaveLength(1);
  });

  it('deletes no more cookies once the step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.deleteCookies', () => stalled.promise);
    await expect(surface.clearCookies([cookie('a'), cookie('b')], operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('storage.deleteCookies');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('storage.deleteCookies')).toHaveLength(1);
  });

  it('reads the call timing out as OPERATION_TIMEOUT before input went out, and as ACTION_MAY_HAVE_COMMITTED after', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.setCookie', () => stalled.promise);
    const timeout = new AbortController();
    const reason = { name: 'EngineError', code: 'OPERATION_TIMEOUT', message: 'the operation exceeded its 5000ms budget' };
    const setting = surface.setCookies([cookie('a')], { signal: timeout.signal, timeoutMs: 5_000, origin: 'test' });
    await vi.waitFor(() => expect(fake.calls('storage.setCookie')).toHaveLength(1));
    timeout.abort(reason);
    await expect(setting).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const aborted = new AbortController();
    aborted.abort(reason);
    await expect(surface.cookies({ signal: aborted.signal, timeoutMs: 5_000, origin: 'test' })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    const cancelled = new AbortController();
    cancelled.abort(new Error('the test ended'));
    await expect(surface.cookies({ signal: cancelled.signal, timeoutMs: 5_000, origin: 'test' })).rejects.toMatchObject({ code: 'CANCELLED' });
    stalled.resolve({ result: {} });
  });

  it('shows and keeps no tab a restart opened after its step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const shown = surface.shownTab()!.context;
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    await expect(surface.restart(operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.create');
    created.resolve({ result: { context: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browsingContext.close').map((each) => each.params['context'])).toContain('late'));
    expect(surface.shownTab()!.context).toBe(shown);
    expect(surface.openTabs().map((tab) => tab.context)).toEqual([shown]);
  });

  it('sizes no more tabs once the step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.openTab(operation());
    const before = fake.calls('browsingContext.setViewport').length;
    const stalled = deferred<Answer>();
    fake.answers.set('browsingContext.setViewport', () => stalled.promise);
    await expect(surface.resize({ width: 800, height: 600 }, operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.setViewport');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('browsingContext.setViewport')).toHaveLength(before + 1);
  });
});

describe('BidiSurface history', () => {
  it('waits until the tab shows another entry, not for the document it leaves', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    // The page answers `complete` throughout; only the sandbox's mark tells the entry moved, on the third read.
    const states = ['here', 'here', 'complete'];
    fake.answers.set('script.callFunction', (params) => {
      const target = params['target'];
      const sandbox = typeof target === 'object' && target !== null && 'sandbox' in target ? target.sandbox : undefined;
      const declaration = String(params['functionDeclaration']);
      if (sandbox === undefined) return { result: { type: 'success', result: { type: 'string', value: JSON.stringify('complete') }, realm: 'r' } };
      if (declaration.includes('popstate')) return { result: { type: 'success', result: { type: 'undefined' }, realm: 'r' } };
      return { result: { type: 'success', result: { type: 'string', value: states.shift() ?? 'complete' }, realm: 'r' } };
    });
    await surface.traverse(surface.shownTab()!, -1, operation());
    expect(states).toEqual([]);
    expect(fake.calls('browsingContext.traverseHistory')).toHaveLength(1);
  });

  it('says there is no page to go back to', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browsingContext.traverseHistory', () => ({ error: 'no such history entry' }));
    await expect(surface.back(operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/no page to go back to/) });
  });
});

describe('bidi().doctor', () => {
  const doctorOptions = (headed: boolean) => ({ app: { declared: {} }, projectRoot: process.cwd(), headed, signal, onNotice: () => undefined });

  it('fails an executablePath that names no executable file', async () => {
    const [check] = await bidi({ executablePath: '/nowhere/chrome' }).doctor!(doctorOptions(false));
    expect(check).toMatchObject({ id: 'browser', status: 'fail' });
    const [found] = await bidi({ executablePath: process.execPath }).doctor!(doctorOptions(false));
    expect(found).toMatchObject({ id: 'browser', status: 'pass' });
  });

  it.runIf(['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64'].includes(`${process.platform}-${process.arch}`))('describes the build the run takes: the headless shell, or full Chrome when headed', async () => {
    vi.stubEnv('E2E_BIDI_BROWSERS_PATH', path.join(tmpdir(), `e2e-bidi-doctor-${process.pid}`));
    const engine = bidi();
    const [headless] = await engine.doctor!(doctorOptions(false));
    expect(headless?.message).toContain('headless shell');
    const [headed] = await engine.doctor!(doctorOptions(true));
    expect(headed?.message).not.toContain('headless shell');
  });
});
