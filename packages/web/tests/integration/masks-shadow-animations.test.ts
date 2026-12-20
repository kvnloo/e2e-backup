/** Mask placement stops animations inside shadow roots too, restores endless ones afterwards, and leaves scroll-driven ones at their scroll progress. */

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { placeMasks, removeMasks } from '@e2e-dev/dom';

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
});

afterAll(async () => {
  await browser.close();
});

it('cancels an endless animation inside a shadow root while masks are placed, and resumes it after', async () => {
  await page.setContent('<div id="host"></div>');
  await page.evaluate(() => {
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' });
    const input = document.createElement('input');
    input.type = 'password';
    shadow.append(input);
    const animation = input.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(100px)' }], { duration: 1_000, iterations: Infinity });
    Object.assign(window, { passwordAnimation: animation });
  });
  const state = await page.evaluate(placeMasks, 'input[type=password i]');
  expect(state.count).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { passwordAnimation: Animation }).passwordAnimation.playState)).toBe('idle');
  await page.evaluate(removeMasks, 'input[type=password i]');
  expect(await page.evaluate(() => (window as unknown as { passwordAnimation: Animation }).passwordAnimation.playState)).toBe('running');
});

it('leaves a scroll-driven animation at the progress its scroller gives it while masks are placed', async () => {
  await page.setViewportSize({ width: 400, height: 300 });
  await page.setContent(`<style>
    body { margin: 0 }
    #bar { position: fixed; top: 0; left: 0; width: 100%; height: 8px; transform-origin: 0 50%; animation: grow linear both; animation-timeline: scroll(root block); }
    @keyframes grow { from { transform: scaleX(0) } to { transform: scaleX(1) } }
  </style><div id="bar"></div><input type="password" style="position: absolute; top: 20px"><div style="height: 2300px"></div>`);
  // Half of the 2000px the root scrolls.
  await page.evaluate(() => scrollTo(0, 1_000));
  const transform = () => page.evaluate(() => getComputedStyle(document.getElementById('bar')!).transform);
  await expect.poll(transform).toBe('matrix(0.5, 0, 0, 1, 0, 0)');
  const state = await page.evaluate(placeMasks, 'input[type=password i]');
  expect(state.count).toBe(1);
  expect(await transform()).toBe('matrix(0.5, 0, 0, 1, 0, 0)');
  await page.evaluate(removeMasks, 'input[type=password i]');
  await page.evaluate(() => scrollTo(0, 0));
  await expect.poll(transform).toBe('matrix(0, 0, 0, 1, 0, 0)');
});
