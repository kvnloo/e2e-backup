import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ViewportSize } from '@e2e-dev/core/engine';
import { isLoopback, withoutSecrets, type JsonObject, type WebDriverTransport } from '../bindings.ts';
import { refused, type DriverCall, type MobileDriverAdapter, type ScreenshotImage } from '../driver.ts';
import { answered, densityUnknown, DriverCallError } from '../errors.ts';
import { readIosBundleId } from '../ios-bundle.ts';
import { boundedCall, centreOf, contains, sameRect } from '../support.ts';
import type { AndroidCoordinates, AppOpenParams, DriverFailure, Envelope, ForegroundAppInfo, InstalledAppInfo, Key, KeyboardInfo, NodeTarget, Point, RawNode, RawSnapshot, Rect, RemoteKey } from '../wire.ts';
import { request, type Method } from './client.ts';
import { IOS_FIELDS, parseAndroidUiHierarchy, parseIosSource } from './source.ts';

const DOUBLE_TAP_GAP_MS = 60;
const TAP_MS = 50;
const POLL_MS = 100;
const FOCUS_WAIT_MS = 3_000;
const RELEASE_MS = 5_000;
const RUNNING_IN_FRONT = 4;
const NOT_INSTALLED = 0;
const SPRINGBOARD = 'com.apple.springboard';

const ANDROID_KEYS: Readonly<Record<Key, number>> = {
  Enter: 66,
  Backspace: 67,
  Delete: 112,
  Tab: 61,
  Escape: 111,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
};

const ANDROID_REMOTE: Readonly<Record<RemoteKey, number>> = {
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  select: 23,
  back: 4,
  menu: 82,
  home: 3,
  play: 126,
  pause: 127,
  'play-pause': 85,
  stop: 86,
  rewind: 89,
  'fast-forward': 90,
  next: 87,
  previous: 88,
};

const ANDROID_BUTTONS = { 'volume-up': 24, 'volume-down': 25, power: 26 } as const;

const IOS_KEYS: Partial<Readonly<Record<Key, string>>> = { Enter: '\n', Backspace: '\b' };

type PointerStep = { readonly type: 'pointerMove'; readonly at: Point; readonly durationMs: number } | { readonly type: 'pointerDown' | 'pointerUp' } | { readonly type: 'pause'; readonly durationMs: number };

const down = { type: 'pointerDown' } as const;
const up = { type: 'pointerUp' } as const;

function moveTo(at: Point, durationMs = 0): PointerStep {
  return { type: 'pointerMove', at, durationMs };
}

function pause(durationMs: number): PointerStep {
  return { type: 'pause', durationMs };
}

function pngSize(data: Buffer): ViewportSize {
  if (data.length < 24 || data.readUInt32BE(0) !== 0x89_50_4E_47) throw failed('ENGINE_FAILURE', 'the WebDriver server returned a screenshot that is not a PNG');
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

function failed(code: DriverFailure['code'], message: string, delivered = false): DriverCallError {
  return new DriverCallError({ code, message, delivered, retryable: false });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Step extends DriverCall {
  changed: boolean;
}

function stepOf(call: DriverCall): Step {
  return Object.assign(boundedCall(call), { changed: false });
}

const UNSUPPORTED: ReadonlySet<DriverFailure['code']> = new Set(['UNSUPPORTED_CAPABILITY']);
const NOT_THERE: ReadonlySet<DriverFailure['code']> = new Set(['UNSUPPORTED_CAPABILITY', 'ELEMENT_NOT_FOUND']);

class AppiumDriver {
  private readonly android: boolean;

  constructor(
    private readonly transport: WebDriverTransport,
    private readonly coordinates: AndroidCoordinates | undefined,
  ) {
    this.android = transport.platform === 'android';
  }

  private scale = 1;

  private async command(method: Method, path: string, call: Step, mutates: boolean, body?: JsonObject, secret?: string): Promise<unknown> {
    const redact = (message: string): string => {
      const shown = withoutSecrets(message, this.transport);
      return secret === undefined || secret === '' ? shown : shown.replaceAll(secret, '[redacted]');
    };
    const session = `session/${encodeURIComponent(this.transport.sessionId)}`;
    const answer = answered(await request(this.transport, { method, path: `${session}/${path}`, mutates, ...(body === undefined ? {} : { body }) }, call, redact));
    if (mutates) call.changed = true;
    if (!isRecord(answer) || !('value' in answer)) throw failed('ENGINE_FAILURE', 'the WebDriver server answered without a value', mutates);
    return answer['value'];
  }

  private read(path: string, call: Step): Promise<unknown> {
    return this.command('GET', path, call, false);
  }

  private mobile(name: string, call: Step, mutates: boolean, args: JsonObject = {}): Promise<unknown> {
    return this.command('POST', 'execute/sync', call, mutates, { script: `mobile: ${name}`, args: [args] });
  }

  private app(bundleId: string): JsonObject {
    return this.android ? { appId: bundleId } : { bundleId };
  }

  private async optional<T>(work: Promise<T>, absent: ReadonlySet<DriverFailure['code']> = UNSUPPORTED): Promise<T | undefined> {
    try {
      return await work;
    } catch (cause) {
      if (cause instanceof DriverCallError && absent.has(cause.failure.code)) return undefined;
      throw cause;
    }
  }

  private async windowSize(call: Step): Promise<ViewportSize> {
    const rect = await this.read('window/rect', call);
    const { width, height } = isRecord(rect) ? rect : {};
    if (typeof width !== 'number' || typeof height !== 'number' || !(width > 0) || !(height > 0)) throw failed('ENGINE_FAILURE', 'the WebDriver server reported no window size');
    return { width, height };
  }

  async start(call: Step): Promise<number> {
    if (this.android) {
      await this.windowSize(call);
      if (this.coordinates === 'px') return this.scale;
      const dpi = (await this.optional(this.mobile('getDisplayDensity', call, false))) ?? (await this.optional(this.read('appium/device/display_density', call)));
      if (typeof dpi !== 'number' || !(dpi > 0)) throw densityUnknown('open the device');
      this.scale = dpi / 160;
      return this.scale;
    }
    const screen = await this.optional(this.mobile('deviceScreenInfo', call, false));
    const reported = isRecord(screen) ? screen['scale'] : undefined;
    if (typeof reported === 'number' && reported > 0) {
      await this.windowSize(call);
      this.scale = reported;
    } else {
      const [window, shot] = [await this.windowSize(call), await this.capture(call)];
      this.scale = shot.width / window.width;
    }
    return this.scale;
  }

  private async keyboard(call: Step): Promise<KeyboardInfo> {
    const shown = (await this.optional(this.mobile('isKeyboardShown', call, false))) ?? (await this.optional(this.read('appium/device/is_keyboard_shown', call)));
    return { state: shown === false ? 'absent' : 'unknown' };
  }

  async snapshot(call: Step): Promise<RawSnapshot> {
    const startedAt = performance.now();
    const snapshot = await this.screen(call);
    const nodes = this.android ? snapshot.nodes : await this.withFocus(snapshot.nodes, call);
    return { ...snapshot, nodes, captureMs: performance.now() - startedAt };
  }

  private async withFocus(nodes: RawNode[], call: Step): Promise<RawNode[]> {
    if (nodes.some(({ focused }) => focused) || !nodes.some(({ role }) => IOS_FIELDS.has(role))) return nodes;
    const element = await this.focused(call);
    const rect = element === undefined ? undefined : await this.rectOf(element, call);
    const field = rect === undefined ? undefined : nodes.find((node) => IOS_FIELDS.has(node.role) && sameRect(node.rect, rect));
    return field === undefined ? nodes : nodes.map((node) => (node === field ? { ...node, focused: true } : node));
  }

  private async screen(call: Step): Promise<RawSnapshot> {
    const viewport = await this.windowSize(call);
    const keyboard = this.android ? await this.keyboard(call) : undefined;
    const source = await this.read('source', call);
    if (typeof source !== 'string') throw failed('ENGINE_FAILURE', 'the WebDriver server returned no page source');
    try {
      return this.android
        ? parseAndroidUiHierarchy(source, { viewport, scale: this.scale, keyboard, coordinates: this.coordinates })
        : parseIosSource(source, { viewport, scale: this.scale });
    } catch (cause) {
      throw failed('ENGINE_FAILURE', (cause as Error).message);
    }
  }

  private async capture(call: Step): Promise<Omit<ScreenshotImage, 'scale'>> {
    const encoded = await this.read('screenshot', call);
    if (typeof encoded !== 'string') throw failed('ENGINE_FAILURE', 'the WebDriver server returned no screenshot');
    const data = Buffer.from(encoded, 'base64');
    return { data, ...pngSize(data), format: 'png' };
  }

  async screenshot(call: Step): Promise<ScreenshotImage> {
    return { ...(await this.capture(call)), scale: this.scale };
  }

  private touch({ x, y }: Point): { x: number; y: number } {
    const scale = this.android ? this.scale : 1;
    return { x: Math.round(x * scale), y: Math.round(y * scale) };
  }

  private async aim(point: Point, target: NodeTarget | undefined, call: Step): Promise<Point> {
    if (target === undefined) return point;
    let last: Rect = target.rect;
    for (;;) {
      const now = nearest(target, last, (await this.screen(call)).nodes);
      if (now === undefined) throw failed('ELEMENT_NOT_FOUND', 'the element is gone from the screen');
      if (sameRect(now.rect, last)) {
        if (now.hittable) return centreOf(now.rect);
        throw failed('ELEMENT_NOT_ACTIONABLE', `the element is ${now.enabled ? 'hidden, under the keyboard, or off the screen' : 'disabled'} now, so nothing was sent`);
      }
      last = now.rect;
      await pauseFor(POLL_MS, call);
    }
  }

  async gesture(steps: readonly PointerStep[], call: Step): Promise<null> {
    const actions = steps.map((step): JsonObject => {
      switch (step.type) {
        case 'pointerMove':
          return { type: 'pointerMove', duration: step.durationMs, origin: 'viewport', ...this.touch(step.at) };
        case 'pause':
          return { type: 'pause', duration: step.durationMs };
        case 'pointerDown':
        case 'pointerUp':
          return { type: step.type, button: 0 };
      }
    });
    try {
      await this.command('POST', 'actions', call, true, { actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions }] });
    } catch (cause) {
      if (cause instanceof DriverCallError && cause.failure.delivered) await this.release();
      throw cause;
    }
    return null;
  }

  private async release(): Promise<void> {
    await this.command('DELETE', 'actions', stepOf({ signal: AbortSignal.timeout(RELEASE_MS), timeoutMs: RELEASE_MS }), true).catch(() => undefined);
  }

  async tap(point: Point, target: NodeTarget | undefined, call: Step, count = 1, gapMs = DOUBLE_TAP_GAP_MS): Promise<null> {
    const at = await this.aim(point, target, call);
    const taps = Array.from({ length: count }, (_, index) => [...(index === 0 ? [] : [pause(gapMs)]), down, pause(TAP_MS), up]);
    return this.gesture([moveTo(at), ...taps.flat()], call);
  }

  async longPress(point: Point, target: NodeTarget | undefined, durationMs: number, call: Step): Promise<null> {
    return this.gesture([moveTo(await this.aim(point, target, call)), down, pause(durationMs), up], call);
  }

  async drag(from: Point, to: Point, target: NodeTarget | undefined, holdMs: number, durationMs: number, call: Step): Promise<null> {
    return this.gesture([moveTo(await this.aim(from, target, call)), down, pause(holdMs), moveTo(to, durationMs), up], call);
  }

  private async focused(call: Step): Promise<string | undefined> {
    const element = await this.optional(this.read('element/active', call), NOT_THERE);
    const id = isRecord(element) ? (element['element-6066-11e4-a52e-4f735466cecf'] ?? element['ELEMENT']) : undefined;
    return typeof id === 'string' ? encodeURIComponent(id) : undefined;
  }

  private async rectOf(element: string, call: Step): Promise<Rect | undefined> {
    const rect = await this.optional(this.read(`element/${element}/rect`, call), NOT_THERE);
    if (!isRecord(rect)) return undefined;
    const [x, y, width, height] = [rect['x'], rect['y'], rect['width'], rect['height']].map(Number) as [number, number, number, number];
    return { x, y, width, height };
  }

  private async holds(element: string, point: Point, call: Step): Promise<boolean> {
    const rect = await this.rectOf(element, call);
    return rect !== undefined && contains(rect, this.touch(point));
  }

  async fill(point: Point, target: NodeTarget | undefined, text: string, sensitive: boolean, keyDelayMs: number | undefined, call: Step): Promise<null> {
    const at = await this.aim(point, target, call);
    await this.gesture([moveTo(at), down, pause(TAP_MS), up], call);
    const element = await this.focusedAt(at, call);
    await this.command('POST', `element/${element}/clear`, call, true);
    await this.send(element, text, sensitive, keyDelayMs, call);
    return null;
  }

  private async focusedAt(point: Point, call: Step): Promise<string> {
    const until = Date.now() + Math.min(FOCUS_WAIT_MS, call.timeoutMs);
    for (;;) {
      const element = await this.focused(call);
      if (element !== undefined && (await this.holds(element, point, call))) return element;
      if (Date.now() + POLL_MS >= until) throw failed('ELEMENT_NOT_ACTIONABLE', 'the field did not take the focus, so nothing was typed');
      await pauseFor(POLL_MS, call);
    }
  }

  private async send(element: string, text: string, sensitive: boolean, keyDelayMs: number | undefined, call: Step): Promise<void> {
    const parts = keyDelayMs === undefined ? [text] : [...text];
    for (const [index, part] of parts.entries()) {
      if (part === '') continue;
      if (index > 0) await pauseFor(keyDelayMs ?? 0, call);
      await this.command('POST', `element/${element}/value`, call, true, { text: part }, sensitive ? text : undefined);
    }
  }

  async typeText(text: string, sensitive: boolean, keyDelayMs: number | undefined, call: Step): Promise<null> {
    const element = await this.focused(call);
    if (element === undefined) throw failed('ELEMENT_NOT_ACTIONABLE', 'no field has the focus');
    await this.send(element, text, sensitive, keyDelayMs, call);
    return null;
  }

  async pressKeyCode(keycode: number, call: Step): Promise<null> {
    await this.mobile('pressKey', call, true, { keycode });
    return null;
  }

  async pressKey(key: Key, call: Step): Promise<null> {
    if (this.android) return this.pressKeyCode(ANDROID_KEYS[key], call);
    const typed = IOS_KEYS[key];
    if (typed === undefined) throw failed('UNSUPPORTED_CAPABILITY', `an iOS device behind WebDriver cannot press ${key}`);
    return this.typeText(typed, false, undefined, call);
  }

  async dismissKeyboard(call: Step): Promise<null> {
    const { state } = this.android ? await this.keyboard(call) : (await this.screen(call)).keyboard;
    if (state !== 'absent') await this.command('POST', 'appium/device/hide_keyboard', call, true, {});
    return null;
  }

  private async appState(bundleId: string, call: Step): Promise<number | undefined> {
    const state = await this.optional(this.mobile('queryAppState', call, false, this.app(bundleId)));
    return typeof state === 'number' ? state : undefined;
  }

  async openApp({ bundleId, url, relaunch, arguments: launchArguments, environment }: AppOpenParams, call: Step): Promise<ForegroundAppInfo> {
    if (this.android && (launchArguments.length > 0 || Object.keys(environment).length > 0)) {
      throw failed('UNSUPPORTED_CAPABILITY', 'an Android device behind WebDriver takes no launch arguments or environment');
    }
    if (bundleId === undefined) {
      if (url === undefined || !this.android) throw failed('INVALID_ARGUMENT', 'opening an app needs its bundle id');
      await this.mobile('deepLink', call, true, { url });
      return (await this.foregroundApp(call)) ?? { bundleId: '' };
    }
    if ((await this.appState(bundleId, call)) === NOT_INSTALLED) throw failed('APP_NOT_INSTALLED', `${bundleId} is not installed`);
    if (relaunch) await this.mobile('terminateApp', call, true, this.app(bundleId));
    if (url !== undefined) await this.mobile('deepLink', call, true, this.android ? { url, package: bundleId } : { url, bundleId });
    else if (!this.android && (relaunch || launchArguments.length > 0)) await this.mobile('launchApp', call, true, { bundleId, arguments: launchArguments, environment });
    else await this.mobile('activateApp', call, true, this.app(bundleId));
    await this.inFront(bundleId, call);
    return { bundleId };
  }

  private async inFront(bundleId: string, call: Step): Promise<void> {
    const until = Date.now() + call.timeoutMs;
    for (;;) {
      const state = await this.appState(bundleId, call);
      if (state === undefined || state === RUNNING_IN_FRONT) return;
      if (Date.now() + POLL_MS >= until) throw failed('APP_NOT_OPEN', `${bundleId} did not come to the front`);
      await pauseFor(POLL_MS, call);
    }
  }

  async foregroundApp(call: Step): Promise<ForegroundAppInfo | null> {
    if (this.android) {
      const name = await this.mobile('getCurrentPackage', call, false);
      return typeof name === 'string' && name !== '' ? { bundleId: name } : null;
    }
    const info = await this.mobile('activeAppInfo', call, false);
    const { bundleId, name, pid } = isRecord(info) ? info : {};
    if (typeof bundleId !== 'string' || bundleId === SPRINGBOARD) return null;
    return { bundleId, ...(typeof name === 'string' && name !== '' ? { name } : {}), ...(typeof pid === 'number' ? { pid } : {}) };
  }

  async closeApp(bundleId: string, call: Step): Promise<null> {
    await this.mobile('terminateApp', call, true, this.app(bundleId));
    return null;
  }

  async listApps(call: Step): Promise<InstalledAppInfo[]> {
    const lists = this.android
      ? [await this.mobile('listApps', call, false)]
      : [await this.mobile('listApps', call, false, { applicationType: 'User' }), await this.mobile('listApps', call, false, { applicationType: 'System' })];
    return lists.flatMap((apps, index) => {
      if (!isRecord(apps)) throw failed('ENGINE_FAILURE', 'the WebDriver server returned no list of apps');
      return Object.entries(apps).map(([bundleId, info]) => {
        const name = isRecord(info) ? (info['CFBundleDisplayName'] ?? info['CFBundleName']) : undefined;
        return { bundleId, system: index === 1, ...(typeof name === 'string' ? { name } : {}) };
      });
    });
  }

  async installApp(path: string, app: string | undefined, reinstall: boolean, call: Step): Promise<InstalledAppInfo> {
    if (!isLoopback(new URL(this.transport.url).hostname)) {
      throw failed('UNSUPPORTED_CAPABILITY', 'the WebDriver server runs on another machine, which cannot read a build here; the device provider has to install it');
    }
    const bundleId = this.android ? app : await readIosBundleId(path).catch((cause: unknown) => {
      throw failed('INVALID_ARGUMENT', `the build's Info.plist cannot be read: ${(cause as Error).message}`);
    });
    if (bundleId === undefined) throw failed('INVALID_ARGUMENT', 'name the package this build installs as');
    if (reinstall) await this.mobile('removeApp', call, true, this.app(app ?? bundleId));
    await this.mobile('installApp', call, true, this.android ? { appPath: path } : { app: path });
    return { bundleId, system: false };
  }

  async uninstallApp(bundleId: string, call: Step): Promise<boolean> {
    if ((await this.mobile('isAppInstalled', call, false, this.app(bundleId))) !== true) return false;
    await this.mobile('removeApp', call, true, this.app(bundleId));
    return true;
  }

  async post(path: string, call: Step, body: JsonObject = {}): Promise<null> {
    await this.command('POST', path, call, true, body);
    return null;
  }

  async run(name: string, call: Step, args: JsonObject = {}): Promise<null> {
    await this.mobile(name, call, true, args);
    return null;
  }

  pressIos(name: string, call: Step): Promise<null> {
    return this.run('pressButton', call, { name });
  }

  async isLocked(call: Step): Promise<boolean> {
    const locked = await this.mobile('isLocked', call, false);
    if (typeof locked !== 'boolean') throw failed('ENGINE_FAILURE', 'the WebDriver server reported no lock state');
    return locked;
  }

  async readClipboard(call: Step): Promise<string> {
    const content = await this.command('POST', 'appium/device/get_clipboard', call, false, { contentType: 'plaintext' });
    return typeof content === 'string' ? Buffer.from(content, 'base64').toString('utf8') : '';
  }
}

async function pauseFor(ms: number, { signal, timeoutMs }: DriverCall): Promise<void> {
  if (ms >= timeoutMs) throw failed('TIMEOUT', 'the call ran out of time');
  await delay(ms, undefined, { signal }).catch(() => {
    throw failed('CANCELLED', 'the call was cancelled');
  });
}

function nearest({ role, identifier, label }: NodeTarget, near: Rect, nodes: readonly RawNode[]): RawNode | undefined {
  const was = centreOf(near);
  const distance = ({ rect }: RawNode): number => Math.hypot(centreOf(rect).x - was.x, centreOf(rect).y - was.y);
  return nodes
    .filter((node) => node.role === role && node.identifier === identifier && node.label === label)
    .reduce<RawNode | undefined>((best, node) => (best === undefined || distance(node) < distance(best) ? node : best), undefined);
}

async function perform<T>(call: DriverCall, mutates: boolean, work: (step: Step) => Promise<T>): Promise<Envelope<T>> {
  const step = stepOf(call);
  try {
    return { ok: true, value: await work(step) };
  } catch (cause) {
    const failure: DriverFailure = cause instanceof DriverCallError
      ? cause.failure
      : { code: 'ENGINE_FAILURE', message: cause instanceof Error ? cause.message : 'the WebDriver driver failed', delivered: mutates, retryable: false };
    return { ok: false, error: step.changed ? { ...failure, delivered: true, retryable: false } : failure };
  }
}

export async function attachWebDriver(transport: WebDriverTransport, coordinates: AndroidCoordinates | undefined, call: DriverCall): Promise<MobileDriverAdapter> {
  const driver = new AppiumDriver(transport, coordinates);
  const scale = await driver.start(stepOf(call));
  const android = transport.platform === 'android';
  const read = <T>(given: DriverCall, work: (step: Step) => Promise<T>): Promise<Envelope<T>> => perform(given, false, work);
  const act = <T>(given: DriverCall, work: (step: Step) => Promise<T>): Promise<Envelope<T>> => perform(given, true, work);
  return {
    session: {
      sessionId: `webdriver-${randomUUID().slice(0, 8)}`,
      device: { id: 'webdriver', name: android ? 'Android device' : 'iOS device', platform: transport.platform, kind: 'device', booted: true },
      unit: android ? (coordinates ?? 'dp') : 'pt',
      scale,
    },
    close: async () => ({ ok: true, value: null }),
    snapshot: (_params, given) => read(given, (at) => driver.snapshot(at)),
    screenshot: ({ format }, given) => (format === 'png' ? read(given, (at) => driver.screenshot(at)) : Promise.resolve(refused('UNSUPPORTED_CAPABILITY', 'a WebDriver screenshot is a PNG'))),
    tap: ({ point, target }, given) => act(given, (at) => driver.tap(point, target, at)),
    multiTap: ({ point, target, count, intervalMs }, given) => act(given, (at) => driver.tap(point, target, at, count, intervalMs)),
    longPress: ({ point, target, durationMs }, given) => act(given, (at) => driver.longPress(point, target, durationMs, at)),
    swipe: ({ from, to, durationMs }, given) => act(given, (at) => driver.gesture([moveTo(from), down, moveTo(to, durationMs), up], at)),
    drag: ({ from, to, target, holdMs, durationMs }, given) => act(given, (at) => driver.drag(from, to, target, holdMs, durationMs, at)),
    fill: ({ point, target, text, sensitive, keyDelayMs }, given) => act(given, (at) => driver.fill(point, target, text, sensitive, keyDelayMs, at)),
    typeText: ({ text, sensitive, keyDelayMs }, given) => act(given, (at) => driver.typeText(text, sensitive, keyDelayMs, at)),
    pressKey: ({ key }, given) => act(given, (at) => driver.pressKey(key, at)),
    dismissKeyboard: (given) => act(given, (at) => driver.dismissKeyboard(at)),
    back: (given) => act(given, (at) => driver.post('back', at)),
    home: (given) => act(given, (at) => (android ? driver.pressKeyCode(ANDROID_REMOTE.home, at) : driver.pressIos('home', at))),
    alert: (action, given) => act(given, (at) => driver.post(`alert/${action}`, at)),
    openApp: (params, given) => act(given, (at) => driver.openApp(params, at)),
    closeApp: (bundleId, given) => act(given, (at) => driver.closeApp(bundleId, at)),
    installApp: ({ path, bundleId, reinstall }, given) => act(given, (at) => driver.installApp(path, bundleId, reinstall, at)),
    uninstallApp: (bundleId, given) => act(given, (at) => driver.uninstallApp(bundleId, at)),
    listApps: (given) => read(given, (at) => driver.listApps(at)),
    clearAppData: (bundleId, given) => act(given, (at) => driver.run('clearApp', at, android ? { appId: bundleId } : { bundleId })),
    foregroundApp: (given) => read(given, (at) => driver.foregroundApp(at)),
    lock: (given) => act(given, (at) => driver.run('lock', at)),
    unlock: (given) => act(given, (at) => driver.run('unlock', at)),
    isLocked: (given) => read(given, (at) => driver.isLocked(at)),
    readClipboard: (given) => read(given, (at) => driver.readClipboard(at)),
    writeClipboard: (text, given) => act(given, (at) => driver.post('appium/device/set_clipboard', at, { content: Buffer.from(text).toString('base64'), contentType: 'plaintext' })),
    setLocation: ({ latitude, longitude }, given) => act(given, (at) => driver.post('location', at, { location: { latitude, longitude, altitude: 0 } })),
    ...(android
      ? {
          pressRemote: (key: RemoteKey, given: DriverCall) => act(given, (at) => driver.pressKeyCode(ANDROID_REMOTE[key], at)),
          pressButton: (button: keyof typeof ANDROID_BUTTONS, given: DriverCall) => act(given, (at) => driver.pressKeyCode(ANDROID_BUTTONS[button], at)),
        }
      : {}),
  };
}
