import { secrets } from '@e2e-dev/core';
import { describe, expect, it } from 'vitest';
import { web, type WebAppOptions } from '../../src/index.ts';
import { startWorker } from '../helpers/harness.ts';
import { grantedPermissions, grantPermissions } from '../../src/permissions.ts';

describe('web() and the target app', () => {
  it('needs a destination on the target, and refuses the fields of an installed device app', () => {
    expect(() => web({ app: { url: 'http://localhost:3000' } })).not.toThrow();
    // @ts-expect-error JavaScript callers can omit the options.
    expect(() => web()).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('needs app.url') }),
    );
    for (const key of ['bundleId', 'appPath', 'launchArguments', 'linkBase'] as const) {
      expect(() => web({ app: { url: 'http://localhost:3000', [key]: key === 'launchArguments' ? ['-x'] : 'x' } as never })).toThrowError(
        expect.objectContaining({ message: `app.${key} is declared, which describes an installed device app; a web() target opens app.url` }),
      );
    }
    expect(() => web({ app: { url: 'http://localhost:3000', identity: 'shop' } as never })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'app.identity belongs on the target: { engine: web({ app }), identity }' }),
    );
  });

  it('identifies a fixed app by its normalized URL and a service by name', () => {
    expect(web({ app: { url: 'https://SHOP.test:443/a/../store', service: undefined } }).appIdentity).toBe('https://shop.test/store');
    expect(web({ app: { url: 'file:///tmp/site/index.html' } }).appIdentity).toBeUndefined();
    expect(web({ app: { service: 'frontend', url: undefined } })).toMatchObject({ service: 'frontend', appIdentity: 'service:frontend' });
  });

  it.each([{}, { service: '' }, { service: '  ' }, { service: 7 }, { url: 'https://shop.test', service: 'frontend' }])('refuses an invalid destination %j', (app) => {
    expect(() => web({ app: app as WebAppOptions })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('ignores only loopback ports when identifying a service for reports', () => {
    const engine = web({ app: { service: 'frontend' } });
    const fingerprint = (url: string) => engine.reportAppFingerprint!({ projectRoot: process.cwd(), services: { frontend: { url } } });
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      expect(fingerprint(`http://${host}:3000/shop/`)).toBe(fingerprint(`http://${host}:4000/shop/`));
    }
    expect(fingerprint('https://preview.test:3000/')).not.toBe(fingerprint('https://preview.test:4000/'));
    expect(fingerprint('http://localhost:3000/shop/')).not.toBe(fingerprint('http://127.0.0.1:3000/shop/'));
  });

  it('resolves each service URL at startup and scopes credentials to its origin', async () => {
    const driver = web({ app: { service: 'frontend' }, dedicatedProcess: true });
    for (const port of [3000, 4000]) {
      const origin = `http://localhost:${port}`;
      const { worker } = await startWorker(driver, { services: { frontend: { url: `${origin}/store` } } });
      try {
        expect(worker.app).toMatchObject({ origin, site: 'localhost', file: false, base: { href: `${origin}/store` } });
        expect(worker.credentialScope).toEqual(new Set([origin]));
      } finally {
        await worker.dispose({ signal: AbortSignal.timeout(1_000) });
      }
    }
  });

  it.each([undefined, 'url', {}, { url: 12 }, { url: ' ' }, { url: 'ftp://shop.test' }, { url: 'file:///tmp/index.html' }])('rejects service result %j when the worker starts', async (frontend) => {
    const driver = web({ app: { service: 'frontend' } });
    const scope = { services: { frontend }, projectRoot: process.cwd(), headed: false, signal: AbortSignal.timeout(1_000), onEvent: () => {} };
    const invalid = { code: 'INVALID_CONFIG', message: expect.stringContaining('frontend') };
    await expect(driver.start!(scope)).rejects.toMatchObject(invalid);
  });

  it('requires a plain password with at least six code points', () => {
    const auth = (password: string) => web({ app: { service: 'frontend', basicAuth: { username: 'ada', password } } });
    expect(() => auth(secrets.get('preview') as never)).toThrow(/plain string.*secrets.get.*redacted automatically/);
    expect(() => auth('😀😀😀😀😀')).toThrow(/at least 6/);
    const password = '😀😀😀😀😀😀';
    const encoded = Buffer.from(`ada:${password}`).toString('base64');
    const engine = auth(password);
    expect(engine.appFingerprint).toBe(auth('another-password').appFingerprint);
    expect(engine.appFingerprint).not.toBe(web({ app: { service: 'frontend', basicAuth: { username: 'bea', password } } }).appFingerprint);
    expect(JSON.stringify(engine)).not.toContain('redactions');
    expect(JSON.stringify(engine)).not.toContain(password);
    expect(engine.redactions?.()).toEqual([{ name: 'basicAuth.password', values: [password, encoded, encoded.replace(/=+$/, '')] }]);
    expect({ ...engine }.redactions?.()).toEqual([{ name: 'basicAuth.password', values: [password, encoded, encoded.replace(/=+$/, '')] }]);
  });

  it.each([undefined, ''])('loads with Basic password %j and fails with INVALID_CONFIG when the worker starts', async (password) => {
    const engine = web({ app: { url: 'https://shop.test', basicAuth: { username: 'qa', password } } });
    expect(engine.redactions).toBeUndefined();
    const scope = { projectRoot: process.cwd(), headed: false, signal: AbortSignal.timeout(1_000), onEvent: () => {} };
    await expect(engine.start!(scope)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.basicAuth.password is undefined or empty') });
  });

  it('takes credentials and permissions, and refuses any other', () => {
    const app = { url: 'http://localhost:3000', basicAuth: { username: 'user', password: '<withheld>' }, permissions: 'all' as const };
    expect(() => web({ app })).not.toThrow();
    expect(() => web({ app: { url: 'http://localhost:3000', permisions: 'all' } as WebAppOptions })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^app has unknown key "permisions".*did you mean "permissions"/) }),
    );
  });

  it.each([
    { username: '', password: 'password' },
    { username: 'invalid:name', password: 'password' },
    { username: 'name', password: 'short' },
    { username: 'name', password: 7 },
    { username: 'name', password: { name: 'ref' } },
  ])('rejects invalid Basic credentials without echoing them', (basicAuth) => {
    expect(() => web({ app: { url: 'https://shop.test', basicAuth } as WebAppOptions })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^app\.basicAuth\.(username|password) must/) }),
    );
  });

  it('opens a file app in a browser it launches itself and with no credentials to scope', () => {
    const url = 'file:///tmp/site/index.html';
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining(message) });
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) {
      expect(() => web({ app: { url }, browser })).not.toThrow();
    }
    expect(() => web({ app: { url, basicAuth: { username: 'name', password: 'password' } } })).toThrow(/HTTP origin/);
    const hosted = { name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://localhost:9222' }), release: async () => undefined };
    expect(() => web({ app: { url }, browser: hosted })).toThrowError(
      refused('opens a file app.url, which browser provider "hosted" cannot read'),
    );
    expect(() => web({ app: { url }, connect: { cdpEndpoint: () => 'ws://localhost:9222' } })).toThrowError(
      refused('web({ connect }) attaches to a browser that may run on another machine'),
    );
    expect(() => web({ app: { url, headers: { 'x-preview': 'synthetic' } } })).toThrowError(
      refused("app.headers always goes to the app's origin, which a file does not have"),
    );
    expect(() => web({ app: { url: 'file:8443/report', headers: { 'x-preview': 'synthetic' } }, browser: hosted })).not.toThrow();
  });

  it('takes the permissions its browser grants, and grants only', () => {
    const url = 'http://localhost:3000';
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message });
    expect(() => web({ app: { url, permissions: { 'clipboard-read': 'grant', 'clipboard-write': 'grant' } } })).not.toThrow();
    expect(() => web({ app: { url, permissions: { 'clipboard-read': 'grant' } }, browser: 'webkit' })).not.toThrow();
    expect(() => web({ app: { url, permissions: { 'clipboard-read': 'grant' } }, browser: 'firefox' })).toThrowError(
      refused(expect.stringContaining('app.permissions on firefox has unknown key "clipboard-read"')),
    );
    expect(() => web({ app: { url, permissions: { 'clipboard-wirte': 'grant' } } })).toThrowError(
      refused(expect.stringContaining('did you mean "clipboard-write"')),
    );
    for (const permissions of [['camera'], 'some', null]) {
      expect(() => web({ app: { url, permissions: permissions as WebAppOptions['permissions'] } })).toThrowError(
        refused("app.permissions must be 'all' or an object of permission name to grant, deny, or reset"),
      );
    }
    expect(() => web({ app: { url, permissions: { camera: 'allow' as never } } })).toThrowError(
      refused('app.permissions.camera must be grant, deny, or reset, got "allow"'),
    );
    expect(() => web({ app: { url, permissions: { camera: 'grant', microphone: undefined } } })).not.toThrow();
    expect(grantedPermissions('chromium', { camera: 'grant', microphone: undefined })).toEqual(['camera']);
    for (const state of ['deny', 'reset'] as const) {
      expect(() => web({ app: { url, permissions: { camera: state as never } } })).toThrowError(
        refused(`app.permissions.camera is ${state}, but a web() target only grants; leave the permission out instead`),
      );
    }
  });

  it('takes \'all\' on every browser, granting each permission that browser grants', () => {
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) {
      expect(() => web({ app: { url: 'http://localhost:3000', permissions: 'all' }, browser })).not.toThrow();
    }
    expect(grantedPermissions('firefox', 'all')).toEqual(['geolocation', 'local-network-access', 'notifications', 'persistent-storage', 'push', 'screen-wake-lock']);
    expect(grantedPermissions('chromium', 'all')).toContain('clipboard-read');
    expect(grantedPermissions('webkit', { camera: 'grant' })).toEqual(['camera']);
    expect(grantedPermissions('webkit', undefined)).toEqual([]);
  });

  it("leaves out, for 'all' only, a permission an older browser refuses as unknown, and grants the rest", async () => {
    const olderChrome = () => {
      let held: string[] = [];
      const sent: string[][] = [];
      return {
        sent,
        async grantPermissions(names: string[]) {
          held = [...new Set([...held, ...names])];
          if (held.includes('local-network-access')) throw new Error('browserContext.grantPermissions: Unknown permission type: localNetworkAccess');
          sent.push(held);
        },
        async clearPermissions() {
          held = [];
        },
      };
    };
    const all = grantedPermissions('chromium', 'all');
    const context = olderChrome();
    await grantPermissions(context, all, true);
    expect(context.sent).toEqual([all.filter((name) => name !== 'local-network-access')]);
    await expect(grantPermissions(olderChrome(), ['geolocation', 'local-network-access'], false)).rejects.toThrow('Unknown permission type: localNetworkAccess');
    const broken = { grantPermissions: async () => { throw new Error('Target page, context or browser has been closed'); }, clearPermissions: async () => {} };
    await expect(grantPermissions(broken, all, true)).rejects.toThrow('has been closed');
  });
});
