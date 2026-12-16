// The page functions below run in the window, so the file reads the DOM's types.
/// <reference lib="dom" />

import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { test } from '@e2e-dev/electron';
import { expect } from 'e2e';

/** A page taller than the window, with an element near its top and one far below the window. */
const PAGE = `<title>Masks</title><body style="margin: 0; background: white">
  <div style="height: 100px"></div>
  <div data-testid="near" style="margin-left: 20px; width: 120px; height: 40px; background: rgb(0, 0, 255)"></div>
  <div style="height: 1200px"></div>
  <div data-testid="far" style="margin-left: 60px; width: 120px; height: 40px; background: rgb(0, 128, 0)"></div>
  <div style="height: 600px"></div>
</body>`;

const stored = new Set<string>();

/** Where `toHaveScreenshot(name)` in this file reads its stored screenshot on the `electron` target. */
function storedPath(name: string): string {
  return path.join(import.meta.dirname, 'full-page.e2e.ts-snapshots', `${name}-electron-${process.platform}.png`);
}

test.afterEach(() => {
  for (const file of stored) {
    rmSync(file, { force: true });
  }

  stored.clear();
});

test('paints the masks of a whole-page comparison where their elements sit on a scrolled page', async ({ app, screen }) => {
  // One image pixel per CSS pixel, so the screenshot stored here has the size of the one the comparison takes.
  await app.open({ launchArguments: ['--force-device-scale-factor=1'] });

  await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.loadURL(url), `data:text/html,${encodeURIComponent(PAGE)}`);
  await expect(screen).toHaveTitle('Masks');

  // The reference paints the mask's colour over each element at its place in the page, with the page at its top.
  await screen.evaluate(() => {
    for (const element of document.querySelectorAll('[data-testid]')) {
      const rect = element.getBoundingClientRect();
      const box = document.createElement('div');
      box.setAttribute('data-test-mask', '');
      box.style.cssText = 'position: absolute; z-index: 2147483647; background: #ff00ff;';
      box.style.left = (rect.left + scrollX) + 'px';
      box.style.top = (rect.top + scrollY) + 'px';
      box.style.width = rect.width + 'px';
      box.style.height = rect.height + 'px';
      document.body.append(box);
    }
  });

  const file = storedPath('scrolled-masks');
  mkdirSync(path.dirname(file), { recursive: true });
  stored.add(file);
  copyFileSync(await screen.screenshot({ fullPage: true }), file);

  await screen.evaluate(() => {
    for (const box of document.querySelectorAll('[data-test-mask]')) box.remove();
    scrollTo(0, 600);
  });

  // Scrolled, each element's box is 600 pixels above its place in the page: a mask placed by that box alone misses.
  await expect(screen).toHaveScreenshot('scrolled-masks', {
    fullPage: true,
    mask: [screen.getByTestId('near'), screen.getByTestId('far')],
  });
  expect(await screen.evaluate(() => scrollY)).toBe(600);
});
