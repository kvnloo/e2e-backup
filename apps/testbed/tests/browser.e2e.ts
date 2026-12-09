import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import type { LogEntry, LogStream } from 'e2e';
import { content } from './helpers.ts';

/** The text of each entry `logs` holds now. */
async function texts(logs: LogStream<LogEntry>): Promise<string[]> {
  return (await logs.snapshot()).map((entry) => entry.text);
}

test.describe('browser fixture', { platforms: ['web'], tags: ['browser'] }, () => {
  test.beforeEach(async ({ app }) => {
    await app.open('/browser');
  });

  test('navigation verbs and the URL and title matchers', async ({ browser }) => {
    await expect(browser).toHaveTitle('Browser');

    await browser.goto('/about');
    await expect(browser).toHaveURL('/about');
    await expect(browser).toHaveTitle('About page');
    expect(await browser.url()).toMatch(/\/about$/);
    expect(await browser.title()).toBe('About page');

    await browser.back();
    await expect(browser).toHaveURL('/browser');
    await browser.forward();
    await expect(browser).toHaveURL(/about$/);
  });

  test('a negated matcher passes on the first read that sees the negation', async ({ screen, browser }) => {
    // Each save hides the banner and renames the page for 900 ms, then puts both back.
    await browser.goto(
      content(`<title>Idle</title>
<button onclick="setTimeout(() => { banner.hidden = true; document.title = 'Saving'; }, 200); setTimeout(() => { banner.hidden = false; document.title = 'Idle'; }, 1100)">Save</button>
<p id="banner" role="status">All changes saved</p>`),
    );
    const banner = screen.getByRole('status');
    await screen.getByRole('button', 'Save').tap();
    await expect(banner).not.toBeVisible();
    await expect(banner).toBeVisible();

    await screen.getByRole('button', 'Save').tap();
    await expect(browser).not.toHaveTitle('Idle');
    await expect(browser).toHaveTitle('Idle');
  });

  test('reload runs the page again', async ({ screen, browser }) => {
    await expect(screen.getByLabel('Loads')).toHaveText('loads: 1');
    await browser.reload();
    await expect(screen.getByLabel('Loads')).toHaveText('loads: 2');
  });

  test('an init script runs before the page reads it, from the next load on', async ({ screen, browser }) => {
    await expect(screen.getByLabel('Random')).toHaveText('random: unseeded');
    await browser.addInitScript((value) => { Math.random = () => value; }, 0.5);
    await browser.reload();
    await expect(screen.getByLabel('Random')).toHaveText('random: seeded');
  });

  test('the viewport size is what the page measures', async ({ screen, browser }) => {
    await browser.setViewport({ width: 500, height: 700 });
    await expect(screen.getByLabel('Viewport')).toHaveText('500x700');
    await browser.setViewport({ width: 1024, height: 640 });
    await expect(screen.getByLabel('Viewport')).toHaveText('1024x640');
  });

  test('cookies set from the test reach the page and read back', async ({ screen, browser }) => {
    await expect(screen.getByLabel('Cookies')).toHaveText('no cookies');

    await browser.setCookies([{ name: 'theme', value: 'dark', url: await browser.url() }]);
    await browser.reload();
    await expect(screen.getByLabel('Cookies')).toContainText('theme=dark');
    const theme = (await browser.cookies()).find((cookie) => cookie.name === 'theme');
    expect(theme?.value).toBe('dark');
  });

  test('cookies(url) returns only the cookies a request to the URL carries', async ({ app, browser }) => {
    const { hostname } = new URL(app.baseUrl);
    await browser.setCookies([
      { name: 'everywhere', value: '1', url: app.baseUrl },
      { name: 'scoped', value: '1', domain: hostname, path: '/browser' },
      { name: 'elsewhere', value: '1', domain: 'other.example', path: '/' },
      { name: 'encrypted', value: '1', domain: 'shop.example', path: '/', secure: true },
      { name: 'shared', value: '1', domain: '.shop.example', path: '/' },
    ]);
    const names = async (urls?: string | string[]) => (await browser.cookies(urls)).map((cookie) => cookie.name).toSorted();

    expect(await names(app.baseUrl)).toEqual(['everywhere']);
    expect(await names('/browser')).toEqual(['everywhere', 'scoped']);
    expect(await names('/browsers')).toEqual(['everywhere']);
    expect(await names('http://shop.example/')).toEqual(['shared']);
    expect(await names('https://shop.example/')).toEqual(['encrypted', 'shared']);
    expect(await names('http://api.shop.example/')).toEqual(['shared']);
    expect(await names(['http://other.example/', '/browser'])).toEqual(['elsewhere', 'everywhere', 'scoped']);
    expect(await names()).toEqual(['elsewhere', 'encrypted', 'everywhere', 'scoped', 'shared']);
  });

  test('app.logs and screen.logs read each console message with its level and where it was logged', async ({ app, screen, browser }) => {
    await browser.goto(content(`<script>
console.log('ready');
console.info('note');
console.warn('slow');
console.error('broken', 42);
console.debug('details');
</script>`));

    await expect.poll(async () => (await app.logs.snapshot()).map(({ level, text }) => [level, text])).toEqual([
      ['info', 'ready'],
      ['info', 'note'],
      ['warning', 'slow'],
      ['error', 'broken 42'],
      ['debug', 'details'],
    ]);
    const [ready] = await app.logs.snapshot();
    expect(ready).toEqual({
      index: expect.any(Number),
      at: expect.any(String),
      level: 'info',
      text: 'ready',
      location: { url: expect.stringContaining('/content?html='), line: 2, column: 9 },
    });
    expect(await screen.logs.snapshot()).toEqual(await app.logs.snapshot());
  });

  test('app.errors and screen.errors read uncaught errors and unhandled rejections with their name, message, and stack', async ({ app, screen, browser }) => {
    await browser.evaluate(() => {
      void Promise.reject(new Error('rejected'));
      setTimeout(() => {
        throw new TypeError('thrown');
      });
      return null;
    });

    await expect.poll(async () => (await app.errors.snapshot()).map(({ name, message }) => [name, message]).toSorted()).toEqual([
      ['Error', 'rejected'],
      ['TypeError', 'thrown'],
    ]);
    for (const error of await app.errors.snapshot()) {
      expect(error.stack).toContain(`${error.name}: ${error.message}`);
    }
    expect(await screen.errors.snapshot()).toEqual(await app.errors.snapshot());
  });

  test('watch() holds what arrives after it, and subscribe() delivers held and new entries until it is ended or aborted', async ({ app, browser }) => {
    await browser.evaluate(() => {
      console.log('earlier');
      return null;
    });
    await expect.poll(() => texts(app.logs)).toEqual(['earlier']);

    const later = app.logs.watch();
    const all: string[] = [];
    const unsubscribe = app.logs.subscribe((entry) => all.push(entry.text));
    const controller = new AbortController();
    const watched: string[] = [];
    later.subscribe((entry) => watched.push(entry.text), { signal: controller.signal });

    expect(await texts(later)).toEqual([]);
    expect(all).toEqual(['earlier']);

    await browser.evaluate(() => {
      console.log('later');
      return null;
    });
    await expect.poll(() => texts(later)).toEqual(['later']);
    expect(all).toEqual(['earlier', 'later']);
    expect(watched).toEqual(['later']);

    unsubscribe();
    controller.abort();
    await browser.evaluate(() => {
      console.log('last');
      return null;
    });
    await expect.poll(() => texts(later)).toEqual(['later', 'last']);
    expect(all).toEqual(['earlier', 'later']);
    expect(watched).toEqual(['later']);
  });

  test('a background tab keeps its own screen.logs and screen.errors, read without showing it and after it closes', async ({ app, screen, browser, context }) => {
    const second = await context.newScreen();
    await second.goto(content("<script>console.warn('second tab'); setTimeout(() => { throw new Error('second tab'); });</script>"));

    await expect.poll(async () => (await second.errors.snapshot()).map((error) => error.message)).toEqual(['second tab']);
    expect(await texts(second.logs)).toEqual(['second tab']);
    expect(await texts(app.logs)).toEqual(['second tab']);
    expect(await screen.logs.snapshot()).toEqual([]);
    expect(await screen.errors.snapshot()).toEqual([]);
    await expect(browser).toHaveURL('/browser');

    await second.close();

    expect(await texts(second.logs)).toEqual(['second tab']);
    expect((await second.errors.snapshot()).map((error) => error.message)).toEqual(['second tab']);
  });

  test('app.restart() keeps the attempt\'s entries on app and on the first screen', async ({ app, screen, browser }) => {
    await browser.evaluate(() => {
      console.log('before restart');
      return null;
    });
    await expect.poll(() => texts(app.logs)).toEqual(['before restart']);

    await app.restart();
    await browser.evaluate(() => {
      console.log('after restart');
      return null;
    });

    await expect.poll(() => texts(app.logs)).toEqual(['before restart', 'after restart']);
    expect(await texts(screen.logs)).toEqual(['before restart', 'after restart']);
  });

  test('a context made with context.create() starts with no entries and keeps its own', async ({ app, browser, context }) => {
    await browser.evaluate(() => {
      console.log('default context');
      return null;
    });
    await expect.poll(() => texts(app.logs)).toEqual(['default context']);

    const other = await context.create({ name: 'other' });
    expect(await other.app.logs.snapshot()).toEqual([]);
    await other.app.open('/browser');
    await other.screen.evaluate(() => {
      console.log('other context');
      return null;
    });

    await expect.poll(() => texts(other.app.logs)).toEqual(['other context']);
    expect(await texts(other.screen.logs)).toEqual(['other context']);
    expect(await texts(app.logs)).toEqual(['default context']);
    await other.close();
  });

  test('failOnAppError passes a test whose page threw nothing', { failOnAppError: true }, async ({ app }) => {
    expect(await app.errors.snapshot()).toEqual([]);
  });

  test(
    'failOnAppError fails a test whose page threw',
    { failOnAppError: true, fail: 'the page throws on purpose, and failOnAppError fails the test for it' },
    async ({ app, browser }) => {
      await browser.evaluate(() => {
        setTimeout(() => {
          throw new Error('thrown on purpose');
        });
        return null;
      });
      await expect.poll(async () => (await app.errors.snapshot()).length).toBe(1);
    },
  );
});

test('app.logs, app.errors, and the screen\'s hold nothing before app.open()', { platforms: ['web'], tags: ['browser'] }, async ({ app, screen }) => {
  expect(await app.logs.snapshot()).toEqual([]);
  expect(await app.errors.snapshot()).toEqual([]);
  expect(await screen.logs.snapshot()).toEqual([]);
  expect(await screen.errors.snapshot()).toEqual([]);
});

test('the browser names its engine and reports a version before any page opens', { platforms: ['web'], tags: ['browser'] }, async ({ browser }) => {
  expect(['chromium', 'firefox', 'webkit']).toContain(browser.name);
  expect(browser.version).toMatch(/^\d+(\.\d+)*$/);
});

test('a test skips on the browsers it does not cover', { platforms: ['web'], tags: ['browser'] }, async ({ browser }) => {
  test.skip(browser.name !== 'chromium', 'covers Chromium only');
  expect(browser.name).toBe('chromium');
});

// A serial group's members share one session, each under an attempt id of its own.
test.describe('browser identity in a serial group', { serial: true, platforms: ['web'], tags: ['browser'] }, () => {
  let first = '';

  test('the first member reads the identity', ({ browser }) => {
    expect(['chromium', 'firefox', 'webkit']).toContain(browser.name);
    first = browser.version;
  });

  test('the second member reads the same browser', ({ browser }) => {
    expect(browser.version).toBe(first);
  });
});

test('offline fails the page\'s requests and navigations until the test goes back online', { platforms: ['web'], tags: ['browser'] }, async ({ app, screen, browser }) => {
  await app.open('/browser');
  await expect(screen.getByLabel('Network')).toHaveText('online');
  await browser.setNetwork('offline');
  await expect(screen.getByLabel('Network')).toHaveText('offline');
  await screen.getByRole('button', 'Ping').tap();
  await expect(screen.getByLabel('Ping')).toHaveText('no answer');
  const failure = await browser.reload().then(() => undefined, (error: unknown) => error);
  expect(failure).toMatchObject({ code: 'ACTION_FAILED' });
  await browser.setNetwork('online');
  await app.open('/browser');
  await expect(screen.getByLabel('Network')).toHaveText('online');
  await screen.getByRole('button', 'Ping').tap();
  await expect(screen.getByLabel('Ping')).toHaveText('answered');
});

test('emulated media reaches the page\'s own @media rules, from the first paint on', { platforms: ['web'], tags: ['browser'] }, async ({ app, screen, browser }) => {
  await browser.emulateMedia({ colorScheme: 'dark' });
  await app.open('/browser');
  await expect(screen.getByLabel('Media')).toHaveText('dark, full motion');
  await browser.emulateMedia({ reducedMotion: 'reduce' });
  await expect(screen.getByLabel('Media')).toHaveText('dark, reduced motion');
  await app.restart();
  await app.open('/browser');
  await expect(screen.getByLabel('Media')).toHaveText('dark, reduced motion');
  await browser.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await expect(screen.getByLabel('Media')).toHaveText('light, full motion');
});
