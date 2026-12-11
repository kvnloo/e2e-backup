/** A `check()` or `uncheck()` whose change closes its own popup tab, through the public `launch(web())` API. */
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import { web } from '../../src/index.ts';

const ROUTES: Readonly<Record<string, string>> = {
  '/opener': `<!doctype html><button onclick="window.open('/popup', '_blank')">Open</button>`,
  '/popup': `<!doctype html><label><input type="checkbox" onchange="window.close()">Done</label><label><input type="checkbox" checked onchange="window.close()">Keep open</label><label><input type="checkbox" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">Refuse</label><label><input type="checkbox" onclick="event.preventDefault(); window.close()">Refuse now</label><label><input type="checkbox" onchange="this.checked = false; window.close()">Revert</label><label><input type="checkbox" onmousedown="window.close()">Close on press</label><label><input type="checkbox" class="window-revert">Revert on window</label><div id="host"></div><script>window.addEventListener('change', (event) => { if (event.target.classList.contains('window-revert')) { event.target.checked = false; window.close(); } }); document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<label><input type="checkbox" onchange="window.close()">Shadow done</label>';</script>`,
};

describe('a popup tab a checkbox closes', () => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    prepared = prepare(web(), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    try {
      await prepared?.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('treats a check or an uncheck whose change closes its own popup tab as done', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const change of [(popup: typeof session.screen) => popup.getByRole('checkbox', 'Done').check(), (popup: typeof session.screen) => popup.getByRole('checkbox', 'Keep open').uncheck(), (popup: typeof session.screen) => popup.getByRole('checkbox', 'Shadow done').check()]) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(change(popup)).resolves.toBeUndefined();
    }
  });

  it('fails a check its box refuses, though its popup tab closes after a read found the box unchanged', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('checkbox', 'Refuse').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails a check whose box refuses the click, closes its popup tab on mousedown, or is set back as its change closes the tab', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const name of ['Refuse now', 'Revert', 'Close on press', 'Revert on window']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', name).check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });
});
