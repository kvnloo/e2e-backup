import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebDriverTransport } from '../../src/bindings.ts';
import type { DriverCall } from '../../src/driver.ts';
import type { RawNode } from '../../src/wire.ts';
import { createWebDriverSession, deleteWebDriverSession } from '../../src/webdriver-entry.ts';
import { attachWebDriver } from '../../src/webdriver/driver.ts';
import { parseAndroidUiHierarchy, parseIosSource } from '../../src/webdriver/source.ts';
import { rawPng } from '../helpers/png.ts';

const TOKEN = 'Bearer super-secret-token';

interface Received {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: any;
}

type Reply = { readonly status?: number; readonly value?: unknown; readonly location?: string } | 'drop' | 'hang';

const closing: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closing.splice(0).map((close) => close()));
});

async function appium(reply: (request: Received) => Reply): Promise<{ readonly url: string; readonly requests: Received[]; sent(): string[] }> {
  const requests: Received[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const received = { method: request.method ?? '', url: request.url ?? '', headers: request.headers, body: text === '' ? undefined : JSON.parse(text) };
    requests.push(received);
    const answer = reply(received);
    if (answer === 'drop') return void request.socket.destroy();
    if (answer === 'hang') return;
    response.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...(answer.location === undefined ? {} : { location: answer.location }) });
    response.end(JSON.stringify({ value: answer.value ?? null }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closing.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/wd/hub?region=eu`;
  return {
    url,
    requests,
    sent: () => requests.filter(({ method, url: at }) => method !== 'GET' && !at.includes('execute/sync')).map(({ method, url: at }) => `${method} ${at.replace(/^\/wd\/hub\/session\/s1\//, '').replace('?region=eu', '')}`),
  };
}

const signal = (): AbortSignal => new AbortController().signal;
const call = (given: AbortSignal = signal(), timeoutMs = 2_000): DriverCall => ({ signal: given, timeoutMs });
const refusal = (error: string, message: string, status = 500): Reply => ({ status, value: { error, message, stacktrace: '' } });

describe('createWebDriverSession and deleteWebDriverSession', () => {
  const asked = (url: string) => ({ url, headers: { authorization: TOKEN }, platform: 'ios', capabilities: { platformName: 'iOS' } }) as const;

  it('opens one session under the server\'s path and query, and ends it with the same headers', async () => {
    const server = await appium(({ method }) => (method === 'POST' ? { value: { sessionId: 's/1', capabilities: { udid: 'A' } } } : {}));
    const session = await createWebDriverSession(asked(server.url), signal());
    expect(session).toEqual({
      transport: { kind: 'webdriver', platform: 'ios', url: server.url, headers: { authorization: TOKEN }, sessionId: 's/1' },
      capabilities: { udid: 'A' },
    });
    await deleteWebDriverSession(session.transport, signal());
    expect(server.requests).toMatchObject([
      { method: 'POST', url: '/wd/hub/session?region=eu', headers: { authorization: TOKEN }, body: { capabilities: { alwaysMatch: { platformName: 'iOS' }, firstMatch: [{}] } } },
      { method: 'DELETE', url: '/wd/hub/session/s%2F1?region=eu', headers: { authorization: TOKEN } },
    ]);
  });

  it.each<[string, Reply]>([
    ['the connection drops', 'drop'],
    ['the server redirects', { status: 307, location: '/elsewhere' }],
  ])('sends a session request once when %s, and warns that a session may be open', async (_name, reply) => {
    const server = await appium(() => reply);
    await expect(createWebDriverSession(asked(server.url), signal())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('may have opened a session') });
    expect(server.requests).toHaveLength(1);
  });

  it('keeps the request\'s secrets out of the error a server echoes them in', async () => {
    const server = await appium(({ headers }) => refusal('session not created', `rejected ${headers.authorization}`));
    const failure = await createWebDriverSession(asked(server.url), signal()).catch((cause: unknown) => cause as Error);
    expect(failure).toMatchObject({ message: expect.stringContaining('rejected [redacted]') });
  });

  it.each([
    ['http://appium.example/wd/hub', {}],
    ['https://user:pass@appium.example', {}],
    ['https://appium.example/#fragment', {}],
    ['https://appium.example', { authorization: 'a\r\nx-injected: 1' }],
    ['https://appium.example', { Host: 'other.example' }],
  ])('refuses %s with headers %o before it sends anything', async (url, headers) => {
    await expect(createWebDriverSession({ url, headers: headers as Record<string, string>, platform: 'ios', capabilities: {} }, signal())).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  });

  it('takes a session that already ended as released, and reports any other failure', async () => {
    let reply = refusal('invalid session id', 'A session is either terminated or not started', 404);
    const server = await appium(() => reply);
    const transport: WebDriverTransport = { kind: 'webdriver', platform: 'ios', url: server.url, sessionId: 's1' };
    await deleteWebDriverSession(transport, signal());
    reply = refusal('unknown error', 'the farm is down');
    await expect(deleteWebDriverSession(transport, signal())).rejects.toMatchObject({ message: expect.stringContaining('the farm is down') });
  });
});

const ANDROID_SOURCE = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy rotation="0"><android.widget.FrameLayout class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2400]">
<android.widget.Button class="android.widget.Button" package="com.example.app" text="Save" resource-id="com.example.app:id/save" bounds="[300,600][600,750]" />
</android.widget.FrameLayout></hierarchy>`;

const IOS_SOURCE = `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Demo" label="Demo" enabled="true" visible="true" x="0" y="0" width="390" height="844">
<XCUIElementTypeSecureTextField type="XCUIElementTypeSecureTextField" name="pin" label="PIN" value="••••" enabled="true" visible="true" x="20" y="100" width="350" height="40"/>
</XCUIElementTypeApplication></AppiumAUT>`;

const FIELD = { 'element-6066-11e4-a52e-4f735466cecf': 'field' };

async function attached(platform: 'ios' | 'android', override: (request: Received) => Reply | undefined = () => undefined) {
  const server = await appium((request) => {
    const given = override(request);
    if (given !== undefined) return given;
    const { url, body } = request;
    if (url.includes('/window/rect')) return { value: platform === 'android' ? { x: 0, y: 0, width: 1080, height: 2400 } : { x: 0, y: 0, width: 390, height: 844 } };
    if (url.includes('/source')) return { value: platform === 'android' ? ANDROID_SOURCE : IOS_SOURCE };
    if (url.includes('/screenshot')) return { value: Buffer.from(rawPng(1, 1, 8, 2, [[0, 0, 0, 0]])).toString('base64') };
    if (url.includes('/element/active')) return { value: FIELD };
    if (url.includes('/element/field/rect')) return { value: { x: 20, y: 100, width: 350, height: 40 } };
    if (body?.script === 'mobile: getDisplayDensity') return { value: 480 };
    if (body?.script === 'mobile: deviceScreenInfo') return { value: { scale: 3 } };
    if (body?.script === 'mobile: isKeyboardShown') return { value: false };
    return {};
  });
  const transport: WebDriverTransport = { kind: 'webdriver', platform, url: server.url, sessionId: 's1', headers: { authorization: TOKEN } };
  return { server, driver: await attachWebDriver(transport, undefined, call()) };
}

const save = { role: 'android.widget.Button', identifier: 'com.example.app:id/save', label: 'Save', rect: { x: 100, y: 200, width: 100, height: 50 } };
const pin = { role: 'SecureTextField', identifier: 'pin', label: 'PIN', rect: { x: 20, y: 100, width: 350, height: 40 } };

describe('the WebDriver driver', () => {
  it('reads an Android screen in dp and taps it in the server\'s pixels', async () => {
    const { server, driver } = await attached('android');
    expect(driver.session).toMatchObject({ unit: 'dp', scale: 3, device: { platform: 'android' } });
    const screen = await driver.snapshot({ interactiveOnly: false }, call());
    expect(screen).toMatchObject({ ok: true, value: { unit: 'dp', viewport: { width: 360, height: 800 }, appBundleId: 'com.example.app', keyboard: { state: 'absent' }, nodes: [{}, save] } });
    expect(await driver.tap!({ point: { x: 150, y: 225 }, target: save }, call())).toEqual({ ok: true, value: null });
    expect(server.sent()).toEqual(['POST actions']);
    const [pointer] = server.requests.at(-1)!.body.actions;
    expect(pointer).toMatchObject({ type: 'pointer', parameters: { pointerType: 'touch' } });
    expect(pointer.actions).toMatchObject([{ type: 'pointerMove', x: 450, y: 675, origin: 'viewport' }, { type: 'pointerDown' }, { type: 'pause' }, { type: 'pointerUp' }]);
  });

  it('follows an element that moved, and sends no input for one that is gone', async () => {
    let source = ANDROID_SOURCE.replace('[300,600][600,750]', '[300,900][600,1050]');
    const { server, driver } = await attached('android', ({ url }) => (url.includes('/source') ? { value: source } : undefined));
    await driver.tap!({ point: { x: 150, y: 225 }, target: save }, call());
    expect(server.requests.at(-1)!.body.actions[0].actions[0]).toMatchObject({ x: 450, y: 975 });
    source = source.replace('text="Save"', 'text="Saved"');
    expect(await driver.tap!({ point: { x: 150, y: 325 }, target: save }, call())).toMatchObject({ ok: false, error: { code: 'ELEMENT_NOT_FOUND', delivered: false } });
    expect(server.sent()).toEqual(['POST actions']);
  });

  it.each<[string, Reply, object]>([
    ['the connection drops', 'drop', { code: 'ENGINE_FAILURE', delivered: true }],
    ['the call runs out of time', 'hang', { code: 'TIMEOUT', delivered: true }],
    ['the server does not know the command', refusal('unknown command', 'no such route', 404), { code: 'UNSUPPORTED_CAPABILITY', delivered: false }],
  ])('sends a gesture once when %s, and says whether it may have reached the device', async (_name, reply, error) => {
    const { server, driver } = await attached('android', ({ method, url }) => (method === 'POST' && url.includes('/actions') ? reply : undefined));
    expect(await driver.tap!({ point: { x: 1, y: 1 } }, call(signal(), 200))).toMatchObject({ ok: false, error: { ...error, retryable: false } });
    expect(server.sent().filter((sent) => sent === 'POST actions')).toHaveLength(1);
  });

  it('types into the field it tapped, and hides sensitive text and headers in a failure after that input', async () => {
    const { server, driver } = await attached('ios', ({ url, body }) => (url.includes('/value') ? refusal('invalid element state', `cannot type ${body.text} with ${TOKEN}`, 400) : undefined));
    const typed = { point: { x: 195, y: 120 }, target: pin, text: 'hunter2', sensitive: true };
    const answer = await driver.fill!.call(driver, typed, call());
    expect(server.sent()).toEqual(['POST actions', 'POST element/field/clear', 'POST element/field/value']);
    expect(answer).toMatchObject({ ok: false, error: { code: 'ELEMENT_NOT_ACTIONABLE', delivered: true, message: expect.stringContaining('cannot type [redacted] with [redacted]') } });
  });

  it('reports an app that is not installed without closing or starting anything', async () => {
    const { server, driver } = await attached('ios', ({ body }) => (body?.script === 'mobile: queryAppState' ? { value: 0 } : undefined));
    const before = server.requests.length;
    const answer = await driver.openApp!({ bundleId: 'com.example.gone', relaunch: true, arguments: [], environment: {} }, call());
    expect(answer).toMatchObject({ ok: false, error: { code: 'APP_NOT_INSTALLED', delivered: false } });
    expect(server.requests.slice(before).map(({ body }) => body.script)).toEqual(['mobile: queryAppState']);
  });
});

describe('page sources', () => {
  const ios = { viewport: { width: 390, height: 844 }, scale: 3 };
  const android = { viewport: { width: 1080, height: 2400 }, scale: 3 };
  const byRole = (nodes: readonly RawNode[], role: string) => nodes.find((node) => node.role === role);

  it('reads an iOS source into canonical nodes, without the text of a secure field', () => {
    const { nodes, keyboard, appName } = parseIosSource(
      `<AppiumAUT><XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Demo" label="Demo" enabled="true" visible="true" x="0" y="0" width="390" height="844">
<XCUIElementTypeSecureTextField type="XCUIElementTypeSecureTextField" name="pin" label="PIN" value="1234" enabled="true" visible="true" x="20" y="100" width="350" height="40"/>
<XCUIElementTypeSwitch type="XCUIElementTypeSwitch" label="Tom &amp; &#x4A;erry" value="1" enabled="false" visible="true" x="20" y="150" width="50" height="30"/>
<XCUIElementTypeButton type="XCUIElementTypeButton" label="Under" enabled="true" visible="true" x="20" y="700" width="50" height="30"/>
<XCUIElementTypeKeyboard type="XCUIElementTypeKeyboard" enabled="true" visible="true" x="0" y="583" width="390" height="261"><XCUIElementTypeKey type="XCUIElementTypeKey" name="q" label="q" enabled="true" visible="true" x="0" y="600" width="39" height="50"/></XCUIElementTypeKeyboard>
</XCUIElementTypeApplication></AppiumAUT>`,
      ios,
    );
    expect(appName).toBe('Demo');
    expect(nodes.map(({ depth }) => depth)).toEqual([0, 1, 1, 1, 1, 2]);
    expect(byRole(nodes, 'SecureTextField')).toMatchObject({ secure: true, identifier: 'pin', label: 'PIN', hittable: true });
    expect(JSON.stringify(nodes)).not.toContain('1234');
    expect(byRole(nodes, 'Switch')).toMatchObject({ label: 'Tom & Jerry', checked: true, enabled: false, hittable: false });
    expect(byRole(nodes, 'Button')).toMatchObject({ hittable: false, onKeyboard: false });
    expect(byRole(nodes, 'Key')).toMatchObject({ onKeyboard: true });
    expect(keyboard).toEqual({ state: 'visible', frame: { x: 0, y: 583, width: 390, height: 261 } });
  });

  it('reads an Android hierarchy in dp or pixels, without the text of a password field', () => {
    const xml = `<hierarchy><node class="android.widget.FrameLayout" package="com.example.app" bounds="[0,0][1080,2400]">
<node class="android.widget.EditText" package="com.example.app" password="true" text="1234" content-desc="PIN" bounds="[0,300][300,600]"/>
<node class="android.widget.EditText" package="com.example.app" text="Name" hint="Name" bounds="[0,600][300,900]"/>
<node class="android.widget.CheckBox" package="com.android.systemui" text="Wi-Fi" checkable="true" checked="false" bounds="[0,900][300,1200]"/>
</node></hierarchy>`;
    const { nodes, unit, viewport } = parseAndroidUiHierarchy(xml, android);
    expect([unit, viewport]).toEqual(['dp', { width: 360, height: 800 }]);
    expect(nodes[1]).toMatchObject({ secure: true, label: 'PIN', rect: { x: 0, y: 100, width: 100, height: 100 } });
    expect(JSON.stringify(nodes)).not.toContain('1234');
    expect(nodes[2]).toMatchObject({ hintShowing: true, placeholder: 'Name' });
    expect(nodes[2]).not.toHaveProperty('value');
    expect(nodes[3]).toMatchObject({ checked: false, bundleId: 'com.android.systemui' });
    expect(parseAndroidUiHierarchy(xml, { ...android, coordinates: 'px' })).toMatchObject({ unit: 'px', scale: 1, viewport: { width: 1080, height: 2400 } });
  });

  it.each([
    ['a document type', '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a text="&x;"/>', /document type declaration/],
    ['an undefined entity', '<a text="&x;"/>', /entity XML does not define/],
    ['an unclosed element', '<a><b></a>', /not well-formed/],
    ['endless nesting', '<a>'.repeat(600), /nested deeper/],
  ])('refuses %s', (_name, xml, message) => {
    expect(() => parseAndroidUiHierarchy(xml, android)).toThrow(message);
    expect(() => parseIosSource(xml, ios)).toThrow(message);
  });

  it('cuts a source with too many elements, and says so', () => {
    const { nodes, truncated } = parseAndroidUiHierarchy(`<hierarchy>${'<node class="android.view.View"/>'.repeat(20_010)}</hierarchy>`, android);
    expect(truncated).toBe(true);
    expect(nodes.length).toBeLessThanOrEqual(20_000);
  });
});
