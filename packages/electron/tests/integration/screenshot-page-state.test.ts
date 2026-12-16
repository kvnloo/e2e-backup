/**
 * What a screenshot leaves of the page it captures: animations and caret
 * colours as the app set them, in a real app with one window.
 */

import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp } from './app.ts';

/** Whether a window a test captures is shown: Windows captures nothing of a hidden one, and Linux draws on a virtual display. Hidden on macOS, where a shown one would take the developer's screen. */
const SHOWN = process.platform !== 'darwin';

/** The main process of an app with one window that shows `html`. */
function showing(html: string): string {
  return `app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN} }).loadURL(${JSON.stringify(dataUrl(html))}));`;
}

describe('a screenshot', () => {
  it('leaves an animation the app paused paused, and resumes an endless one', async () => {
    await using context = await launchApp(showing(`<title>Page</title><div id="paused"></div><div id="running"></div><script>
      for (const id of ['paused', 'running']) document.getElementById(id).animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000, iterations: Infinity });
      document.getElementById('paused').getAnimations()[0].pause();
    </script>`));
    await context.app.open();
    const screen = await context.waitForScreen({ title: 'Page' });

    await screen.screenshot();

    expect(await screen.evaluate(() => ['paused', 'running'].map((id) => document.getElementById(id)?.getAnimations()[0]?.playState))).toEqual(['paused', 'running']);
  });

  it('gives back the caret colours the app set, in a shadow root that resets styles and on plain text too', async () => {
    await using context = await launchApp(showing(`<title>Page</title>
      <style>textarea { caret-color: red !important; }</style>
      <textarea id="styled"></textarea>
      <p id="plain">text</p>
      <div id="host"></div>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<style>:host { all: initial; } input { caret-color: blue; }</style><input>';
      </script>`));
    await context.app.open();
    const screen = await context.waitForScreen({ title: 'Page' });
    const carets = () => screen.evaluate(() => [document.getElementById('styled'), document.getElementById('plain'), document.getElementById('host')?.shadowRoot?.querySelector('input')].map((element) => (element ? getComputedStyle(element).caretColor : null)));

    expect(await carets()).toEqual(['rgb(255, 0, 0)', 'rgb(0, 0, 0)', 'rgb(0, 0, 255)']);

    await screen.screenshot();

    expect(await carets()).toEqual(['rgb(255, 0, 0)', 'rgb(0, 0, 0)', 'rgb(0, 0, 255)']);
  });
});
