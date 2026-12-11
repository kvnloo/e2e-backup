/** Clicks, checks, and key presses that close their own window, on a real app through the public `launch(electron())` API. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { electron } from '../../src/engine.ts';
import { electronBinary } from './electron-binary.ts';

const OPENER = `<title>Opener</title><button onclick="window.open('popup.html')">Open</button>`;

// Each control closes the window a different way: on click, on mousedown, on its change, on a timer after it refuses
// its click, and on a Shift keydown.
const POPUP = `<title>Popup</title>
<style>body { margin: 0 } button { display: block; border: 0; width: 200px; height: 60px }</style>
<button onclick="window.close()">CloseOnClick</button>
<button onmousedown="window.close()">CloseOnMouseDown</button>
<input type="checkbox" aria-label="CloseOnChange" onchange="window.close()">
<input type="checkbox" aria-label="RefuseThenClose" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">
<script>addEventListener('keydown', (event) => event.key === 'Shift' && window.close())</script>`;

const MAIN = `const { app, BrowserWindow } = require('electron');
app.on('window-all-closed', () => undefined);
app.whenReady().then(() => new BrowserWindow({ show: false, width: 500, height: 400 }).loadFile('opener.html'));
`;

describe('a window closed by its own input on Electron', () => {
  let directory = '';
  let host: Context<ReturnType<typeof electron>>;

  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-closing-'));
    writeFileSync(path.join(directory, 'main.js'), MAIN);
    writeFileSync(path.join(directory, 'opener.html'), OPENER);
    writeFileSync(path.join(directory, 'popup.html'), POPUP);
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'closing-test', main: 'main.js' }));
    host = await launch(electron({ executablePath: electronBinary() }), { app: { appPath: '.' }, cwd: directory });
  });

  afterAll(async () => {
    await host?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  type Session = Context<ReturnType<typeof electron>>;
  type Popup = Awaited<ReturnType<Session['waitForScreen']>>;

  /** Opens the popup once per input, runs the input on it, and checks that only the opener is left. */
  async function closeWith(inputs: [string, (popup: Popup) => Promise<void>][]): Promise<void> {
    await using session = await host.create();
    await session.app.open();
    for (const [name, input] of inputs) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await input(popup);
      expect(await session.screens(), name).toHaveLength(1);
    }
  }

  it('treats a click, a check, or a key press that closes its own window as done', async () => {
    await closeWith([
      ['click()', (popup) => popup.getByRole('button', 'CloseOnClick').click()],
      ['click() on mousedown', (popup) => popup.getByRole('button', 'CloseOnMouseDown').click()],
      ['dblclick()', (popup) => popup.getByRole('button', 'CloseOnClick').dblclick()],
      ['click() with Shift', (popup) => popup.getByRole('button', 'CloseOnClick').click({ modifiers: ['Shift'] })],
      ['check()', (popup) => popup.getByRole('checkbox', 'CloseOnChange').check()],
      ["press('Enter')", (popup) => popup.getByRole('button', 'CloseOnClick').press('Enter')],
      ["press('Shift+Enter')", (popup) => popup.getByRole('button', 'CloseOnClick').press('Shift+Enter')],
      ['tapAt() on mousedown', (popup) => popup.tapAt({ x: 100, y: 90 })],
    ]);
  });

  it('fails a check its box refuses, though its window closes after a read found the box unchanged', async () => {
    await using session = await host.create();
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('checkbox', 'RefuseThenClose').check()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('did not check it') });
  });

  it('fails a click or a key press on a window that closed before it', async () => {
    await using session = await host.create();
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    const button = popup.getByRole('button', 'CloseOnClick');
    await popup.evaluate(() => {
      setTimeout(() => window.close());
      return null;
    });
    await expect.poll(async () => (await session.screens()).length).toBe(1);
    await expect(button.click({ timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the screen has closed') });
    await expect(button.press('Enter', { timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the screen has closed') });
  });
});
