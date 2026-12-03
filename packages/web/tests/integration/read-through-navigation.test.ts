/**
 * A read the page's own navigation cuts off, such as a WebMCP listing right
 * after a tool that answered and then reloaded the page, is read again on the
 * new document once it has loaded, instead of failing on the document being
 * torn down.
 */

import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright-core';
import { EngineError, type OperationContext } from '@e2e-dev/core/engine';
import { PlaywrightSurface } from '../../src/surface.ts';
import { ignoreTrace, noSecrets } from '../helpers/secrets.ts';

/** The race Playwright reports when the document a read runs in is replaced. */
const RACE = 'page.evaluate: Execution context was destroyed, most likely because of a navigation';

/** How long `/slow-image` takes, which holds back the `load` of `/late-load`. */
const SLOW_IMAGE_MS = 300;

/**
 * `/page?name=<name>` is titled `<name>`. `/late-load` is titled `loading`
 * until its `load` event, which a slow image holds back. `/hung-load` never
 * fires `load`: its image never answers.
 */
function startServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://host');
    if (url.pathname === '/slow-image') {
      setTimeout(() => response.writeHead(204).end(), SLOW_IMAGE_MS);
      return;
    }
    if (url.pathname === '/hung-image') return;
    response.writeHead(200, { 'content-type': 'text/html' });
    if (url.pathname === '/late-load') {
      response.end(`<!doctype html><title>loading</title><img src="/slow-image">
        <script>addEventListener('load', () => { document.title = 'loaded'; });</script>`);
    } else if (url.pathname === '/hung-load') {
      response.end('<!doctype html><title>hung</title><img src="/hung-image">');
    } else {
      response.end(`<!doctype html><title>${url.searchParams.get('name') ?? 'page'}</title>`);
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}

describe('surface.readThroughNavigation', () => {
  const surface = new PlaywrightSurface({ viewport: { width: 320, height: 200 } });
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-read-through-navigation-'));
  const signal = new AbortController().signal;
  const operation = (timeoutMs = 10_000): OperationContext => ({ signal, timeoutMs, runId: 'reads', attemptId: 'reads', origin: 'test' });
  let server: Server;
  let origin: string;
  let page: Page;

  /** Sends the page to `pathname` from inside it and returns once the new document has committed, before it loads. */
  const leaveTo = async (current: Page, pathname: string): Promise<void> => {
    await current.evaluate((target) => { location.href = target; }, pathname);
    await current.waitForURL(`${origin}${pathname}`, { waitUntil: 'commit' });
  };

  beforeAll(async () => {
    ({ server, origin } = await startServer());
    await surface.init({ runId: 'reads', targetName: 'web', projectRoot, app: { site: '127.0.0.1' },
      env: {}, headed: false, workerSlot: 0, signal, log: () => undefined });
  });

  beforeEach(async () => {
    await surface.startAttempt({ attemptId: 'reads', artifactsDir: projectRoot, signal, resolveSecret: noSecrets, ...ignoreTrace });
    page = await surface.ensurePage();
    await page.goto(`${origin}/page?name=first`);
  });

  afterEach(async () => {
    await surface.endAttempt({ signal, timeoutMs: 5_000 });
  });

  afterAll(async () => {
    await surface.dispose({ signal, timeoutMs: 5_000 });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('reads the new document again once it has loaded', async () => {
    const read = vi.fn(async (current: Page) => {
      if (read.mock.calls.length === 1) {
        await leaveTo(current, '/late-load');
        throw new Error(RACE);
      }
      return current.title();
    });
    await expect(surface.readThroughNavigation(operation(), 'read', read)).resolves.toBe('loaded');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads again when the navigation event arrives after the failure', async () => {
    const read = vi.fn(async (current: Page) => {
      if (read.mock.calls.length === 1) {
        // The rejection reaches the catch as a microtask. Emitting on a timer is a
        // macrotask, so the event is not visible until the catch is waiting for it.
        setTimeout(() => {
          // The published Page type hides EventEmitter.emit. The object still emits.
          (current as unknown as EventEmitter).emit('framenavigated', current.mainFrame());
        }, 0);
        throw new Error(RACE);
      }
      return current.title();
    });
    await expect(surface.readThroughNavigation(operation(), 'read', read)).resolves.toBe('first');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('fails with the race itself when no document was replaced, read once', async () => {
    const read = vi.fn(() => Promise.reject(new Error(RACE)));
    await expect(surface.readThroughNavigation(operation(), 'read', read)).rejects.toThrow(RACE);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('times out when the page replaces its document during every read', async () => {
    const read = vi.fn(async (current: Page) => {
      await current.goto(`${origin}/page?name=again`);
      throw new Error(RACE);
    });
    await expect(surface.readThroughNavigation(operation(1_000), 'read', read)).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
      retryable: false,
      message: 'read timed out: the page was still loading a new document after 1000ms',
    });
    expect(read.mock.calls.length).toBeGreaterThan(1);
  });

  it('times out when the new document never finishes loading, read once', async () => {
    const read = vi.fn(async (current: Page) => {
      await leaveTo(current, '/hung-load');
      throw new Error(RACE);
    });
    await expect(surface.readThroughNavigation(operation(1_000), 'read', read)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', retryable: false });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a classified failure, even one that reads like a navigation race', new EngineError('ACTION_MAY_HAVE_COMMITTED', RACE, { retryable: false })],
    ['any other failure', new Error('Target page, context or browser has been closed')],
  ])('throws %s as it is, read once', async (_case, failure) => {
    const read = vi.fn(async (current: Page) => {
      await current.goto(`${origin}/page?name=again`);
      throw failure;
    });
    await expect(surface.readThroughNavigation(operation(), 'read', read)).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
