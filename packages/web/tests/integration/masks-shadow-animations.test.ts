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

it('holds an endless animation inside a shadow root before its start while masks are placed, and resumes it after', async () => {
  await page.setContent('<div id="host"></div>');
  await page.evaluate(() => {
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' });
    const input = document.createElement('input');
    input.type = 'password';
    shadow.append(input);
    const animation = input.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(100px)' }], { duration: 1_000, iterations: Infinity });
    animation.currentTime = 500;
    Object.assign(window, { passwordAnimation: animation });
  });
  const animation = () => page.evaluate(() => {
    const running = (window as unknown as { passwordAnimation: Animation }).passwordAnimation;
    return { playState: running.playState, transform: getComputedStyle(document.getElementById('host')!.shadowRoot!.querySelector('input')!).transform };
  });
  const state = await page.evaluate(placeMasks, 'input[type=password i]');
  expect(state.count).toBe(1);
  expect((await animation()).transform).toBe('none');
  expect((await page.evaluate(removeMasks, 'input[type=password i]')).boxes).toBe(state.boxes);
  expect((await animation()).playState).toBe('running');
});

it('resumes an endless CSS animation where it was once masks are removed, still under the page\'s animation-play-state', async () => {
  await page.setContent(`<style>
    #marquee { display: inline-block; animation: scroll 100s linear infinite }
    #ticker.paused #marquee { animation-play-state: paused }
    @keyframes scroll { from { transform: translateX(100px) } to { transform: translateX(-100px) } }
  </style><div id="ticker"><span id="marquee">news</span></div><input type="password">`);
  const marquee = () => page.evaluate(() => {
    const animation = document.getElementById('marquee')!.getAnimations()[0]!;
    return { time: Number(animation.currentTime), playState: animation.playState };
  });
  await page.evaluate(() => {
    document.getElementById('marquee')!.getAnimations()[0]!.currentTime = 50_000;
  });
  await page.evaluate(placeMasks, 'input[type=password i]');
  await page.evaluate(removeMasks, 'input[type=password i]');
  expect((await marquee()).time).toBeGreaterThanOrEqual(50_000);
  await page.evaluate(() => document.getElementById('ticker')!.classList.add('paused'));
  expect((await marquee()).playState).toBe('paused');
});

it('keeps an endless CSS animation paused once masks are removed when the page paused it in the same task as the masks', async () => {
  await page.setContent(`<style>
    #marquee { display: inline-block; animation: scroll 100s linear infinite }
    #ticker.paused #marquee { animation-play-state: paused }
    @keyframes scroll { from { transform: translateX(100px) } to { transform: translateX(-100px) } }
  </style><div id="ticker"><span id="marquee">news</span></div><input type="password">`);
  await expect.poll(() => page.evaluate(() => document.getElementById('marquee')!.getAnimations()[0]!.pending)).toBe(false);
  await page.evaluate(`document.getElementById('ticker').classList.add('paused'); (${placeMasks.toString()})('input[type=password i]')`);
  await page.evaluate(removeMasks, 'input[type=password i]');
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(await page.evaluate(() => document.getElementById('marquee')!.getAnimations()[0]!.playState)).toBe('paused');
});

it('finishes a finite CSS animation the page paused before its start while masks are placed', async () => {
  await page.setContent(`<style>
    #card { animation: reveal 1s both; animation-play-state: paused }
    @keyframes reveal { from { opacity: 0 } to { opacity: 1 } }
  </style><div id="card">plan</div><input type="password">`);
  const opacity = () => page.evaluate(() => getComputedStyle(document.getElementById('card')!).opacity);
  expect(await opacity()).toBe('0');
  await page.evaluate(placeMasks, 'input[type=password i]');
  expect(await opacity()).toBe('1');
  await page.evaluate(removeMasks, 'input[type=password i]');
});

it('leaves a scroll-driven animation at the progress its scroller gives it while masks are placed', async () => {
  await page.setViewportSize({ width: 400, height: 300 });
  await page.setContent(`<style>
    body { margin: 0 }
    #bar { position: fixed; top: 0; left: 0; width: 100%; height: 8px; transform-origin: 0 50%; animation: grow linear both; animation-timeline: scroll(root block); }
    @keyframes grow { from { transform: scaleX(0) } to { transform: scaleX(1) } }
  </style><div id="bar"></div><input type="password" style="position: absolute; top: 20px"><div style="height: 2300px"></div>`);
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

it('hides a caret whose inline style sets caret-color with !important while masks are placed, and restores the style after', async () => {
  const style = 'caret-color: #ff0000 !important; font: 28px monospace';
  await page.setContent(`<input id="notes" value="Deliver after 10" style="${style}"><form id="order" style="${style}"><input name="style"></form><div id="host"></div>`);
  await page.evaluate((inline) => {
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<textarea style="${inline}"></textarea>`;
  }, style);
  const carets = () => page.evaluate(() => [
    getComputedStyle(document.getElementById('notes')!).caretColor,
    getComputedStyle(document.getElementById('order')!).caretColor,
    getComputedStyle(document.getElementById('host')!.shadowRoot!.querySelector('textarea')!).caretColor,
  ]);
  const styles = () => page.evaluate(() => [
    document.getElementById('notes')!.getAttribute('style'),
    document.getElementById('order')!.getAttribute('style'),
    document.getElementById('host')!.shadowRoot!.querySelector('textarea')!.getAttribute('style'),
  ]);
  expect(await carets()).toEqual(['rgb(255, 0, 0)', 'rgb(255, 0, 0)', 'rgb(255, 0, 0)']);
  await page.evaluate(placeMasks, 'input[type=password i]');
  expect(await carets()).toEqual(['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)']);
  await page.evaluate(() => document.getElementById('notes')!.style.setProperty('caret-color', 'transparent'));
  await page.evaluate(removeMasks, 'input[type=password i]');
  expect(await carets()).toEqual(['rgba(0, 0, 0, 0)', 'rgb(255, 0, 0)', 'rgb(255, 0, 0)']);
  expect((await styles()).slice(1)).toEqual([style, style]);
});
