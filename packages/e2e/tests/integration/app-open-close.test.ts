/** `app.open()` and `app.close()` on the web engine: close ends every tab and keeps the browser context, open opens the app again. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web';

describe('app.open() and app.close() on web', { timeout: 60_000 }, () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createServer((request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(request.url === '/' ? '<title>Page /</title><h1>Hello</h1>' : '<title>Page other</title><h1>Hello</h1>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('opens the app at its URL, closes every tab keeping cookies, and opens it again on the same screen', async () => {
    const context = await launch(web(), { app: { url } });
    try {
      // Nothing is open before the first open: a read fails fast.
      await expect(context.screen.url()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      await context.app.open();
      expect(await context.screen.url()).toBe(`${url}/`);
      await context.setCookies([{ name: 'kept', value: '1', domain: '127.0.0.1', path: '/' }]);
      await context.newScreen('/other');
      expect(await context.screens()).toHaveLength(2);

      // An open with a tab open goes back to the app's URL on the first one, and opens no other.
      await context.screen.navigate('/elsewhere');
      await context.app.open();
      expect(await context.screens()).toHaveLength(2);
      expect(await context.screen.url()).toBe(`${url}/`);

      const { screen } = context;
      await context.app.close();
      expect(await context.screens()).toHaveLength(0);
      expect(await screen.isClosed()).toBe(true);
      await expect(screen.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      await expect(context.screen.url()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      expect((await context.cookies()).map((cookie) => cookie.name)).toEqual(['kept']);

      await context.app.open();
      expect(await context.screens()).toHaveLength(1);
      expect(context.screen).toBe(screen);
      expect(await screen.isClosed()).toBe(false);
      expect(await context.screen.title()).toBe('Page /');

      // A restart opens the app again, keeping the cookies.
      await context.app.open({ restart: true });
      expect(await context.screen.title()).toBe('Page /');
      expect((await context.cookies()).map((cookie) => cookie.name)).toEqual(['kept']);
    } finally {
      await context.close();
    }
  });

  it('opens a fresh tab on screen.navigate() after app.close()', async () => {
    const context = await launch(web(), { app: { url } });
    try {
      await context.screen.navigate('/a');
      await context.app.close();
      await context.screen.navigate('/b');
      expect(await context.screen.url()).toBe(`${url}/b`);
      await context.screen.waitForURL('/b');
    } finally {
      await context.close();
    }
  });
});
