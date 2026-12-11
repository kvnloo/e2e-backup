/** Clicks, checks, and key presses that close their own popup tab, in real browsers through the public `launch(bidi())` API. */
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { bidi } from '../../src/engine-entry.ts';
import { BROWSERS } from './browsers.ts';

const ROUTES: Record<string, string> = {
  '/opener': `<!doctype html><button onclick="window.open('/popup', '_blank')">Open</button>`,
  '/popup': `<!doctype html><style>body{margin:0}button{display:block;border:0;width:200px;height:60px}</style><button onclick="window.close()">CloseOnClick</button><button onpointerdown="window.close()">CloseOnPointerDown</button><button onpointerdown="setTimeout(() => window.close(), 300)">CloseLater</button><input type="checkbox" aria-label="CloseOnChange" onchange="window.close()"><input type="checkbox" aria-label="RefuseThenClose" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">`,
};

/** The centre of the popup's button that closes it on click, and the one that closes it on pointerdown. */
const ON_CLICK = { x: 100, y: 30 };
const ON_POINTER_DOWN = { x: 100, y: 90 };

describe.each(BROWSERS)('a popup closed by its own input on BiDi in %s', (browser) => {
  const server = createServer((request, response) => {
    const html = ROUTES[new URL(request.url ?? '/', 'http://localhost').pathname];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });
  let host: Context<ReturnType<typeof bidi>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    host = await launch(bidi({ browser }), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    await host?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  type Session = Context<ReturnType<typeof bidi>>;
  type Popup = Awaited<ReturnType<Session['waitForScreen']>>;

  /** Opens the popup once per input, runs the input on it, and checks that only the opener is left. */
  async function closeWith(inputs: ((popup: Popup) => Promise<void>)[]): Promise<void> {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    for (const input of inputs) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await input(popup);
      expect(await session.screens()).toHaveLength(1);
    }
  }

  it('treats a key press that closes its own popup tab as done, with or without a modifier', async () => {
    await closeWith([(popup) => popup.getByRole('button', 'CloseOnClick').press('Enter'), (popup) => popup.getByRole('button', 'CloseOnClick').press('Shift+Enter')]);
  });

  it('treats a click that closes its own popup tab before the rest of its input lands as done', async () => {
    await closeWith([
      (popup) => popup.getByRole('button', 'CloseOnPointerDown').click(),
      (popup) => popup.getByRole('button', 'CloseOnPointerDown').click({ modifiers: ['Shift'] }),
      (popup) => popup.getByRole('button', 'CloseOnPointerDown').secondaryTap(),
      (popup) => popup.getByRole('button', 'CloseOnClick').dblclick(),
      (popup) => popup.getByRole('button', 'CloseOnClick').click({ count: 3 }),
      (popup) => popup.tapAt(ON_POINTER_DOWN),
      (popup) => popup.doubleTapAt(ON_CLICK),
    ]);
  });

  it('treats a check whose change closes its own popup tab as done', async () => {
    await closeWith([(popup) => popup.getByRole('checkbox', 'CloseOnChange').check()]);
  });

  it('fails a check its box refuses, though its popup tab closes after a read found the box unchanged', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('checkbox', 'RefuseThenClose').check()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('did not check it') });
  });

  it('fails a tap at a point that waited for a long press whose popup tab closed meanwhile', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await popup.evaluate(() => {
      Reflect.set(window, 'pressed', new Promise((resolve) => addEventListener('pointerdown', resolve, { once: true })));
      return null;
    });
    const pressing = popup.getByRole('button', 'CloseLater').longPress({ duration: 900 }).catch(() => undefined);
    await popup.evaluate(async () => {
      await Reflect.get(window, 'pressed');
      return null;
    });
    await expect(popup.tapAt(ON_CLICK)).rejects.toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('the tab closed') });
    await pressing;
  });

  it('fails a click or a key press on a popup tab that closed before it', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    const button = popup.getByRole('button', 'CloseOnClick');
    await popup.evaluate(() => {
      setTimeout(() => window.close());
      return null;
    });
    await expect.poll(async () => (await session.screens()).length).toBe(1);
    await expect(button.click({ timeout: 1000 })).rejects.toThrow();
    await expect(button.press('Enter', { timeout: 1000 })).rejects.toThrow();
  });
});
