import { secrets } from '@e2e-dev/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoRecorder as ChromiumVideo } from '../../src/chromium/video.ts';
import { launchChromium } from '../../src/chromium/launch.ts';
import { CdpPage } from '../../src/chromium/page.ts';
import { chromiumOf, fakeChromium, driverOf, call, openHandle, startWorker, type OpenedHandle, type RecordedStep, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 1_000 });
let worker: AnyWorker;
let opened: OpenedHandle;
let surface: AnySurface;
vi.mock('../../src/chromium/launch.ts', () => ({ launchChromium: vi.fn() }));

describe('surface lifecycle', () => {
  let browser: ReturnType<typeof fakeChromium>;

  beforeEach(async () => {
    browser = fakeChromium('default');
    vi.mocked(launchChromium).mockResolvedValue(browser);
    vi.spyOn(CdpPage.prototype, 'navigate').mockResolvedValue(undefined);
    ({ worker } = await startWorker({ app: { url: 'http://127.0.0.1:3000/' } }));
    opened = await openHandle(worker);
    surface = opened.handle;
  });

  afterEach(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(1_000) });
    vi.restoreAllMocks();
  });

  it('disposes a context that finishes opening after the launch was cancelled', async () => {
    const controller = new AbortController();
    const { connection } = browser;
    const send = connection.send.bind(connection);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const commands = vi.spyOn(connection, 'send').mockImplementation(async (method, params, session) => {
      const result = await send(method, params, session);
      if (method === 'Target.createBrowserContext') {
        controller.abort();
        await held;
      }
      return result;
    });
    await expect(openHandle(worker, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    release();
    await vi.waitFor(() => expect(commands).toHaveBeenCalledWith('Target.disposeBrowserContext', { browserContextId: 'context-2' }, ''));
    expect(chromiumOf(surface).cookieJar().browserContextId).toBe('context-1');
  });

  it('releases a replacement context when disposal overtakes reset', async () => {
    const { connection } = browser;
    const send = connection.send.bind(connection);
    const commands = vi.spyOn(connection, 'send').mockImplementation(async (method, params, session) => {
      const result = await send(method, params, session);
      if (method === 'Target.createBrowserContext') await opened.close();
      return result;
    });
    await expect(surface.reset(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(commands).toHaveBeenCalledWith('Target.disposeBrowserContext', { browserContextId: 'context-2' }, '');
    expect(() => chromiumOf(surface).cookieJar()).toThrow(/^the context this browser belongs to has closed$/);
  });

  it('keeps the close in turn through video finalization even when the caller times out', async () => {
    await surface.openApp(undefined, operation());
    let resolveHeld!: (value: void) => void;
    const held = new Promise<void>((resolve) => { resolveHeld = resolve; });
    using closing = vi.spyOn(ChromiumVideo.prototype, 'pageClosing').mockReturnValueOnce(held);
    await expect(surface.closeApp(call({ timeoutMs: 10 }))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(closing).toHaveBeenCalledOnce();
    expect(chromiumOf(surface).openTabs()).toEqual([]);
    const reopened = surface.openApp(undefined, operation());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(chromiumOf(surface).openTabs()).toEqual([]);
    resolveHeld();
    await reopened;
    expect(chromiumOf(surface).openTabs()).toHaveLength(1);
    expect(chromiumOf(surface).shownTab()).toBe(chromiumOf(surface).openTabs()[0]);
  });

  it('holds the lifecycle queue while storage.set reads its blob', async () => {
    await surface.openApp(undefined, operation());
    let release!: (text: string) => void;
    const reading = new Promise<string>((resolve) => { release = resolve; });
    const data = new Blob();
    vi.spyOn(data, 'text').mockReturnValue(reading);
    const restoring = expect(surface.storage!.set({ data }, operation())).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    const closing = surface.closeApp(operation());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(chromiumOf(surface).openTabs()).toHaveLength(1);
    release('invalid');
    await restoring;
    await closing;
    expect(chromiumOf(surface).openTabs()).toEqual([]);
  });

  it.each(['first timeout', 'background timeout', 'background close'])('retires a late page after %s', async (scenario) => {
    if (scenario !== 'first timeout') await surface.openApp(undefined, operation());
    const close = vi.spyOn(CdpPage.prototype, 'close');
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const requested = new Promise<void>((resolve) => { started = resolve; });
    const attach = CdpPage.attach.bind(CdpPage);
    vi.spyOn(CdpPage, 'attach').mockImplementationOnce(async (options) => {
      started();
      await held;
      return attach(options);
    });
    const budget = call({ timeoutMs: scenario === 'background close' ? 1_000 : 30 });
    const opening = scenario === 'first timeout' ? surface.openApp(undefined, budget) : surface.screens.open!(budget);
    const rejected = expect(opening).rejects.toBeInstanceOf(Error);
    await requested;
    if (scenario === 'background close') await surface.closeApp(operation());
    else await rejected;
    release();
    await rejected;
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(chromiumOf(surface).openTabs()).toHaveLength(scenario === 'background timeout' ? 1 : 0);
    await surface.openApp(undefined, operation());
    expect(chromiumOf(surface).openTabs()).toHaveLength(1);
  });

  it('guards keyboard input and removes credentials from screen.navigate labels', async () => {
    const steps: RecordedStep[] = [];
    const { shown } = driverOf(surface, steps);
    await expect(shown.keyboard.type(secrets.get('token') as never)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await shown.navigate('https://user:pw@example.test/verify?token=private#test');
    await shown.navigate('/@oskar');
    expect(steps.map((step) => step.label)).toEqual(['https://example.test/verify', '/@oskar']);
  });

  it('rejects foreground activation when the target tab closes during viewport preparation', async () => {
    await surface.openApp(undefined, operation());
    const openedSecond = await surface.screens.open!(operation());
    const chromium = chromiumOf(surface);
    const secondTab = chromium.target(openedSecond.id).tab;
    await chromium.setViewport({ width: 1024, height: 768 });
    const setViewport = CdpPage.prototype.setViewport;
    vi.spyOn(CdpPage.prototype, 'setViewport').mockImplementationOnce(async function (this: CdpPage, size, dsf) {
      await secondTab.page.close();
      return setViewport.call(this, size, dsf).catch(() => undefined);
    });
    const bringToFront = vi.spyOn(CdpPage.prototype, 'bringToFront');
    await expect(
      chromium.showTab(secondTab, new AbortController().signal, { foreground: true }),
    ).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'the tab is closed' });
    expect(bringToFront).not.toHaveBeenCalled();
  });

  it('releases tabWork when foreground bringToFront aborts and absorbs late rejections', async () => {
    await surface.openApp(undefined, operation());
    const chromium = chromiumOf(surface);
    const tab = chromium.shownTab()!;
    let rejectBring!: (cause: unknown) => void;
    let started!: () => void;
    const bringStarted = new Promise<void>((resolve) => { started = resolve; });
    const bringing = new Promise<void>((_, reject) => { rejectBring = reject; });
    vi.spyOn(CdpPage.prototype, 'bringToFront').mockImplementationOnce(() => {
      started();
      return bringing;
    });
    const controller = new AbortController();
    const pending = chromium.showTab(tab, controller.signal, { foreground: true });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await bringStarted;
    controller.abort();
    await rejected;

    const openedSecond = await surface.screens.open!(operation());
    await chromium.showTab(chromium.target(openedSecond.id).tab, new AbortController().signal);
    expect(chromium.shownTab()).toBe(chromium.target(openedSecond.id).tab);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      rejectBring(new Error('late bringToFront failure'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('says the context closed when a handle is read after it was disposed', async () => {
    await opened.close();
    expect(() => chromiumOf(surface).cookieJar()).toThrow(/^the context this browser belongs to has closed$/);
  });
});
