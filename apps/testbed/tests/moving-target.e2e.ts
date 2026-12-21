import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content, failure } from './helpers.ts';

const recordsWhen = (event: string) => `on${event}="window.when = document.querySelector('#target').getAnimations().length === 0 ? 'still' : 'moving'"`;

test.describe('actions on moving elements', { platforms: ['web'] }, () => {
  test('hover reaches a sliding element once it stops', async ({ screen }) => {
    await screen.navigate(content(`
      <style>#target { position: absolute; left: 100px; top: 100px; width: 100px; height: 40px; transition: left 800ms linear; }</style>
      <div id=target ${recordsWhen('mouseenter')}>Slide</div>
    `));
    await screen.evaluate(`() => {
      const target = document.querySelector('#target');
      target.getBoundingClientRect();
      target.style.left = '300px';
    }`);
    await screen.locator('#target').hover();
    expect(await screen.evaluate('window.when')).toBe('still');
  });

  test('check reaches a visually hidden checkbox once its sliding label stops', async ({ screen }) => {
    await screen.navigate(content(`
      <style>
        #target { position: absolute; left: 0; top: 0; width: 100px; height: 40px; transition: left 800ms linear; }
        input { position: absolute; width: 0; height: 0; margin: 0; opacity: 0; }
      </style>
      <input id=box type=checkbox ${recordsWhen('change')}>
      <label id=target for=box>Agree</label>
    `));
    await screen.evaluate(`() => {
      const target = document.querySelector('#target');
      target.getBoundingClientRect();
      target.style.left = '200px';
    }`);
    await screen.locator('#box').check();
    expect(await screen.evaluate('document.querySelector("#box").checked')).toBe(true);
    expect(await screen.evaluate('window.when')).toBe('still');
  });

  test('tap fails saying the element is still moving when it never stops', async ({ screen }) => {
    await screen.navigate(content(`
      <style>
        @keyframes sway { from { left: 0; } to { left: 200px; } }
        button { position: absolute; top: 0; width: 100px; height: 40px; animation: sway 500ms linear infinite; }
      </style>
      <button onclick="window.clicks = (window.clicks ?? 0) + 1">Sway</button>
    `));
    const error = await failure(() => screen.locator('button').tap({ timeout: 1000 }));
    expect(error).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/still moving|not stable/) });
    expect(await screen.evaluate('window.clicks')).toBeUndefined();
  });

  test('click waits for an offscreen element to stop moving before it scrolls to it', async ({ screen }) => {
    await screen.navigate(content(`
      <style>
        #pane { width: 300px; height: 200px; overflow: auto; }
        #spacer { height: 400px; }
        .nudge { animation: nudge 180ms linear infinite alternate; }
        @keyframes nudge { to { transform: translateX(30px); } }
      </style>
      <div id=pane><div id=spacer></div><button class=nudge onclick="window.clicks = (window.clicks ?? 0) + 1">Review</button></div>
      <script>
        const button = document.querySelector('button');
        new IntersectionObserver(([entry]) => { if (entry.isIntersecting) button.classList.remove('nudge'); }, { root: document.querySelector('#pane') }).observe(button);
      </script>
    `));
    const error = await failure(() => screen.getByRole('button', 'Review').click({ timeout: 1000 }));
    expect(error).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('still moving') });
    expect(await screen.evaluate('[window.clicks ?? 0, document.querySelector("#pane").scrollTop]')).toEqual([0, 0]);
  });
});
