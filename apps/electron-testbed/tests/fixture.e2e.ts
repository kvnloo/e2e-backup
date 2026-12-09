import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from '@e2e-dev/electron';
import { credentials, expect } from 'e2e';

/** The page's document, as far as these tests read it: the project compiles without the DOM library. */
interface PageGlobals {
  readonly document: { readonly title: string; querySelector(selector: string): { readonly type: string } | null };
}

/** What a rejected step threw, for checking its code. */
function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined, (error: unknown) => error);
}

test.describe('electron.launch', () => {
  test('gives the test its data directory before the app runs, and launches on what it put there', async ({ context }) => {
    expect(existsSync(context.electron.userDataDir)).toBe(true);
    writeFileSync(path.join(context.electron.userDataDir, 'seeded'), 'by the test');
    await context.electron.launch();
    const read = await context.electron.evaluate(({ app }) => {
      const fs = process.getBuiltinModule('node:fs');
      const file = process.getBuiltinModule('node:path').join(app.getPath('userData'), 'seeded');
      return fs.readFileSync(file, 'utf8');
    });
    expect(read).toBe('by the test');
  });

  test('adds arguments and variables of the test\'s own, and keeps them through a restart', async ({ app, screen, context }) => {
    const launched = (): Promise<{ readonly args: readonly string[]; readonly mode: string | undefined }> =>
      context.electron.evaluate(() => ({ args: process.argv.filter((argument) => argument.startsWith('--greeting=') || argument === '--per-test'), mode: process.env['TESTBED_MODE'] }));
    await context.electron.launch({ launchArguments: ['--per-test'], env: { TESTBED_MODE: 'per-test' } });
    await expect(screen.getByRole('heading', 'Hello from e2e')).toBeVisible();
    // After the target's own arguments, and over the engine's `env`, which is still there.
    expect(await launched()).toEqual({ args: ['--greeting=Hello from e2e', '--per-test'], mode: 'per-test' });
    expect(await context.electron.evaluate(() => process.env['E2E_ELECTRON_HIDDEN'])).toBeDefined();
    await app.restart();
    expect(await launched()).toEqual({ args: ['--greeting=Hello from e2e', '--per-test'], mode: 'per-test' });
  });

  test('starts the app\'s process in the directory the test names', async ({ context }) => {
    await context.electron.launch({ cwd: 'app' });
    expect(await context.electron.evaluate(() => process.cwd())).toMatch(/electron-testbed[\\/]app$/);
  });

  test('starts the next test without them', async ({ app, screen, context }) => {
    await app.open();
    await expect(screen.getByRole('heading', 'Hello from e2e')).toBeVisible();
    expect(await context.electron.evaluate(() => process.env['TESTBED_MODE'] ?? null)).toBeNull();
  });

  test('refuses an argument the engine owns, a variable it never sets, and an option it does not know', async ({ context }) => {
    expect(await failure(context.electron.launch({ launchArguments: ['--user-data-dir=/tmp/elsewhere'] }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('electron.launch({ launchArguments })') });
    expect(await failure(context.electron.launch({ launchArguments: ['-user-data-dir=/tmp/elsewhere'] }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('--user-data-dir') });
    expect(await failure(context.electron.launch({ launchArguments: ['--inspect-port=9229'] }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('--inspect-port') });
    expect(await failure(context.electron.launch({ launchArguments: ['--inspect-brk-node'] }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('--inspect-brk-node') });
    expect(await failure(context.electron.launch({ env: { TOKEN: credentials.user('ada').password as never } }))).toMatchObject({ code: 'POLICY_DENIED' });
    expect(await failure(context.electron.launch({ env: { NODE_OPTIONS: '--inspect' } }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(context.electron.launch({ env: { 'NODE_OPTIONS=--inspect': '1' } }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(context.electron.launch({ env: { '': '1' } }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(context.electron.launch({ cwd: 'no-such-directory' }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('not a directory') });
    expect(await failure(context.electron.launch({ headless: true } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

test.describe('the app not running', () => {
  test('has no active window to hand out', async ({ context }) => {
    let thrown: unknown;
    try {
      context.electron.activeWindow();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'INVALID_STATE' });
  });
});

test.describe('electron.keyboard and a window\'s page', () => {
  test.beforeEach(async ({ app }) => {
    await app.open();
  });

  test('types and presses into whatever holds focus, with a held modifier', async ({ screen, context }) => {
    const username = screen.getByRole('textbox', 'Username');
    await username.focus();
    await context.electron.keyboard.type('ada', { delay: 5 });
    await expect(username).toHaveValue('ada');
    await context.electron.keyboard.down('Shift');
    await context.electron.keyboard.press('ArrowLeft');
    await context.electron.keyboard.up('Shift');
    await context.electron.keyboard.press('Backspace');
    await expect(username).toHaveValue('ad');
    await context.electron.keyboard.press('ControlOrMeta+A');
    await context.electron.keyboard.insertText('grace');
    await expect(username).toHaveValue('grace');
    // A chord with a modifier the test holds leaves it held: the next arrow still selects.
    await username.fill('ada');
    await context.electron.keyboard.down('Shift');
    await context.electron.keyboard.press('Shift+ArrowLeft');
    await context.electron.keyboard.press('ArrowLeft');
    await context.electron.keyboard.up('Shift');
    await context.electron.keyboard.press('Backspace');
    await expect(username).toHaveValue('a');
    expect(await failure(context.electron.keyboard.down('NoSuchKey'))).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(await failure(context.electron.keyboard.type(credentials.user('ada').password as never))).toMatchObject({ code: 'POLICY_DENIED' });
  });

  test('carries held keys and mouse buttons across windows, and releases them on up or window close', async ({ screen, context }) => {
    const first = context.electron.activeWindow();
    const settings = await context.electron.waitForWindow(() => screen.getByRole('button', 'Open settings').tap());
    const watchPointer = (window: typeof first): Promise<void> =>
      window.evaluate(() => {
        const win = globalThis as unknown as {
          addEventListener(type: string, fn: (event: { buttons: number; shiftKey: boolean }) => void): void;
          lastMove?: [number, boolean];
          lastWheel?: [number, boolean];
        };
        win.addEventListener('mousemove', (event) => {
          win.lastMove = [event.buttons, event.shiftKey];
        });
        win.addEventListener('wheel', (event) => {
          win.lastWheel = [event.buttons, event.shiftKey];
        });
      });
    await watchPointer(first);
    await watchPointer(settings);

    await first.activate();
    await context.electron.mouse.move(400, 20);
    await context.electron.mouse.down();
    const username = screen.getByRole('textbox', 'Username');
    await username.focus();
    await context.electron.keyboard.type('abc');
    await context.electron.keyboard.down('Shift');

    await settings.activate();
    await context.electron.mouse.move(40, 20);
    await context.electron.mouse.wheel(0, 30);
    await expect.poll(() => settings.evaluate(() => [(globalThis as { lastMove?: [number, boolean] }).lastMove, (globalThis as { lastWheel?: [number, boolean] }).lastWheel])).toEqual([
      [1, true],
      [1, true],
    ]);
    await context.electron.keyboard.up('Shift');
    await context.electron.mouse.up();

    await first.activate();
    await context.electron.keyboard.press('ArrowLeft');
    await context.electron.keyboard.press('Backspace');
    await context.electron.mouse.move(420, 20);
    await expect(username).toHaveValue('ac');
    expect(await first.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);

    await settings.activate();
    await context.electron.keyboard.down('Shift');
    await context.electron.mouse.down();
    await settings.close();
    await context.electron.mouse.move(430, 20);
    expect(await first.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);

    // Presses queued behind delayed typing on a window that closes before they run reject without leaving input held.
    const reopened = await context.electron.waitForWindow(() => screen.getByRole('button', 'Open settings').tap());
    const slowTyping = failure(context.electron.keyboard.type('abcdefghij', { delay: 120 }));
    const queuedShift = failure(context.electron.keyboard.down('Shift'));
    const queuedMouse = failure(context.electron.mouse.down());
    await new Promise((resolve) => setTimeout(resolve, 40));
    await reopened.close();
    expect(await slowTyping).toBeDefined();
    expect(await queuedShift).toBeDefined();
    expect(await queuedMouse).toBeDefined();
    await context.electron.mouse.move(440, 20);
    expect(await first.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);

    // Releases queued on a closing window reject and still release, as one keyboard and mouse would.
    const closingForUp = await context.electron.waitForWindow(() => screen.getByRole('button', 'Open settings').tap());
    await first.activate();
    await context.electron.keyboard.down('Shift');
    await context.electron.mouse.down();
    await closingForUp.activate();
    const slowTypingForUp = failure(context.electron.keyboard.type('abcdefghij', { delay: 120 }));
    const rejectedShiftUp = failure(context.electron.keyboard.up('Shift'));
    const rejectedMouseUp = failure(context.electron.mouse.up());
    await new Promise((resolve) => setTimeout(resolve, 40));
    await closingForUp.close();
    expect(await slowTypingForUp).toBeDefined();
    expect(await rejectedShiftUp).toBeDefined();
    expect(await rejectedMouseUp).toBeDefined();
    await context.electron.mouse.move(450, 20);
    expect(await first.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);

    // If the window that held input also closes before a pending release on another window rejects, nothing revives.
    const holder = await context.electron.waitForWindow(() => screen.getByRole('button', 'Open settings').tap());
    await first.activate();
    const releaser = await context.electron.waitForWindow(() => screen.getByRole('button', 'Open settings').tap());
    await holder.activate();
    await context.electron.keyboard.down('Shift');
    await context.electron.mouse.down();
    await releaser.activate();
    const slowReleaser = failure(context.electron.keyboard.type('abcdefghij', { delay: 120 }));
    const doomedShiftUp = failure(context.electron.keyboard.up('Shift'));
    const doomedMouseUp = failure(context.electron.mouse.up());
    await new Promise((resolve) => setTimeout(resolve, 40));
    await holder.close();
    await releaser.close();
    await Promise.all([slowReleaser, doomedShiftUp, doomedMouseUp]);
    await first.activate();
    await context.electron.mouse.move(460, 20);
    expect(await first.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);
  });

  test('runs code in the active window\'s page, with its argument and its own error', async ({ context }) => {
    const window = context.electron.activeWindow();
    expect(window.isActive()).toBe(true);
    expect(await window.evaluate(() => (globalThis as unknown as PageGlobals).document.title)).toBe('Sign In');
    expect(await window.evaluate((name: string) => (globalThis as unknown as PageGlobals).document.querySelector(`[name=${name}]`)?.type, 'password')).toBe('password');
    expect(await window.evaluate(async () => await Promise.resolve({ nested: [1, 2] }))).toEqual({ nested: [1, 2] });
    expect(await failure(window.evaluate(() => { throw new Error('from the page'); }))).toMatchObject({ code: 'EVALUATE_FAILED', message: expect.stringContaining('from the page') });
    expect(await failure(window.evaluate((held: unknown) => held, { nested: [credentials.user('ada').password] }))).toMatchObject({ code: 'POLICY_DENIED' });
    // An argument JSON would change (Infinity becomes null) is refused rather than sent changed.
    expect(await failure(window.evaluate((held: unknown) => held, { v: Number.POSITIVE_INFINITY }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // What comes back is plain data, as from the main process: a bigint as its digits, a function left out.
    expect(await window.evaluate(() => ({ big: 10n, run: () => 1, kept: 'yes' }))).toEqual({ big: '10', kept: 'yes' });
    // The new document is there when reload() resolves: what the old one held is gone, with no wait.
    await window.evaluate(() => {
      (globalThis as { marked?: boolean }).marked = true;
    });
    await window.reload();
    expect(await window.evaluate(() => (globalThis as { marked?: boolean }).marked ?? null)).toBeNull();
    expect(await window.evaluate(() => (globalThis as unknown as { document: { readyState: string } }).document.readyState)).toBe('complete');
  });

  test('moves, presses, and scrolls with the mouse where the test points it', async ({ screen, context }) => {
    const box = await screen.getByRole('button', 'Add one').boundingBox();
    if (box === null) throw new Error('the button has no box');
    await context.electron.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await context.electron.mouse.down();
    await context.electron.mouse.up();
    await expect(screen.getByTestId('count')).toHaveText('1');
    // A right press is no click.
    await context.electron.mouse.down({ button: 'right' });
    await context.electron.mouse.up({ button: 'right' });
    await expect(screen.getByTestId('count')).toHaveText('1');
    const scrolled = (): Promise<number> => context.electron.activeWindow().evaluate(() => (globalThis as unknown as { scrollY: number }).scrollY);
    const before = await scrolled();
    await context.electron.mouse.wheel(0, 200);
    await expect.poll(scrolled).toBeGreaterThan(before);
    expect(await failure(context.electron.mouse.move(Number.NaN, 0))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(context.electron.mouse.down({ button: 'side' as never }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

test.describe('expect(context.electron) and the fixture\'s waits', () => {
  test.beforeEach(async ({ app }) => {
    await app.open();
  });

  test('waits for the active window\'s URL and title, and says what it saw when they never come', async ({ context }) => {
    const here = await context.electron.activeWindow().url();
    const controls = here.replace(/index\.html$/, 'controls.html');
    await expect(context.electron).toHaveURL(/app\/index\.html$/);
    await expect(context.electron).toHaveURL(here);
    await expect(context.electron).not.toHaveURL(controls);
    // A string with a scheme and no host is the URL it parses to alone, never a path under the window's own.
    await expect(context.electron).not.toHaveURL('file:index.html');
    await expect(context.electron).toHaveURL(/APP\/INDEX\.HTML$/, { ignoreCase: true });
    await expect(context.electron).not.toHaveURL(/APP\/INDEX\.HTML$/);
    // A RegExp of another realm is one too.
    await expect(context.electron).toHaveURL(runInNewContext('/index\\.html$/') as RegExp);
    await expect(context.electron).toHaveTitle('Sign In');
    // A string is the whole title, not a part of it.
    await expect(context.electron).not.toHaveTitle('Sign');
    await expect(context.electron).not.toHaveTitle('Controls');
    // The title stays, so its negation fails at the deadline rather than on a read the deadline cut short.
    expect(await failure(expect(context.electron).not.toHaveTitle('Sign In', { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: title "Sign In"') });
    // The wait goes on through the page load, to the absolute URL it names.
    const opened = context.electron.evaluate(() => (globalThis as unknown as { testbedOpen: (page: string) => Promise<void> }).testbedOpen('controls.html'));
    await context.electron.waitForURL(controls);
    await opened;
    await expect(context.electron).toHaveTitle(/^Contr/);
    expect(await failure(expect(context.electron).toHaveTitle('Sign In', { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: title "Controls"') });
    expect(await failure(context.electron.waitForURL(here, { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('controls.html') });
  });

  test('refuses a URL with nothing to resolve against, and an option it does not take', async ({ context }) => {
    // An Electron app has no base URL, and the window's own moves with the wait.
    for (const relative of ['index.html', 'sub/page.html', '/index.html', '']) {
      expect(await failure(expect(context.electron).toHaveURL(relative))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('absolute URL') });
      expect(await failure(context.electron.waitForURL(relative))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(await failure(expect(context.electron).toHaveURL(/x/, { ignoreCase: 'yes' } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(context.electron.waitForURL(/x/, { ignoreCase: true } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(expect(context.electron).toHaveTitle('x', { ignoreCase: true } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  test('reads the OS window\'s title for a document with none', async ({ context }) => {
    await context.electron.evaluate(({ BrowserWindow }) => {
      const untitled = new BrowserWindow({ show: false, title: 'Inspector' });
      untitled.on('page-title-updated', (event) => event.preventDefault());
      void untitled.loadURL('data:text/html,<h1>No title</h1>');
    });
    await (await context.electron.window({ title: 'Inspector' })).activate();
    await expect(context.electron).toHaveTitle('Inspector');
  });

  test('waits for the OS window\'s title when the main process answers late', async ({ context }) => {
    await context.electron.evaluate(({ BrowserWindow }) => {
      const untitled = new BrowserWindow({ show: false, title: 'Inspector' });
      untitled.on('page-title-updated', (event) => event.preventDefault());
      const getTitle = untitled.getTitle.bind(untitled);
      let slow = false;
      (globalThis as unknown as { slowTitleOnce: () => void }).slowTitleOnce = () => {
        slow = true;
      };
      untitled.getTitle = () => {
        if (slow) {
          slow = false;
          const until = Date.now() + 1500;
          while (Date.now() < until);
        }
        return getTitle();
      };
      void untitled.loadURL('data:text/html,<h1>No title</h1>');
    });
    await (await context.electron.window({ title: 'Inspector' })).activate();
    await context.electron.evaluate(() => (globalThis as unknown as { slowTitleOnce: () => void }).slowTitleOnce());
    // The main process answers after a second and a half: until then the window has no title to compare, not an empty one.
    expect(await failure(expect(context.electron).not.toHaveTitle('Inspector', { timeout: 3000 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: title "Inspector"') });
  });

  test('reads the title of the window that is active when the read answers', async ({ context }) => {
    await context.electron.evaluate(({ BrowserWindow }) => {
      void new BrowserWindow({ show: false, title: 'Secondary' }).loadURL('data:text/html,<title>Secondary</title>');
    });
    const secondary = await context.electron.window({ title: 'Secondary' });
    // The first window's title takes 800 ms to read, and is the one asked for.
    await context.electron.activeWindow().evaluate(() => {
      Object.defineProperty((globalThis as unknown as { document: object }).document, 'title', {
        get: () => {
          const until = Date.now() + 800;
          while (Date.now() < until);
          return 'Late Primary';
        },
      });
    });
    const waiting = failure(expect(context.electron).toHaveTitle('Late Primary', { timeout: 3000 }));
    await secondary.activate();
    // The read of the first window answers after the other became active: it is not the active window's title.
    expect(await waiting).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: title "Secondary"') });
  });

  test('reads the window that became active without waiting for the read of the one before', async ({ context }) => {
    await context.electron.evaluate(({ BrowserWindow }) => {
      void new BrowserWindow({ show: false, title: 'Secondary' }).loadURL('data:text/html,<title>Secondary</title>');
    });
    const secondary = await context.electron.window({ title: 'Secondary' });
    // The first window's title takes longer to read than the whole assertion may take.
    await context.electron.activeWindow().evaluate(() => {
      Object.defineProperty((globalThis as unknown as { document: object }).document, 'title', {
        get: () => {
          const until = Date.now() + 3000;
          while (Date.now() < until);
          return 'Slow Primary';
        },
      });
    });
    const waiting = expect(context.electron).toHaveTitle('Secondary', { timeout: 1500 });
    await secondary.activate();
    await waiting;
  });

  test('fails on a dialog nothing answered, as any step does', async ({ context }) => {
    await context.electron.activeWindow().evaluate(() => {
      setTimeout(() => (globalThis as unknown as { confirm(message: string): boolean }).confirm('Sure?'), 0);
    });
    await expect.poll(async () => String(await failure(expect(context.electron).toHaveURL(/index\.html$/)))).toContain('unhandled confirm dialog: Sure?');
    await expect(context.electron).toHaveURL(/index\.html$/);
  });

  test('waits through the window closing while the app opens another', async ({ context }) => {
    const waiting = context.electron.waitForURL(/controls\.html$/, { timeout: 5000 });
    await context.electron.evaluate(({ app, BrowserWindow }) => {
      app.removeAllListeners('window-all-closed');
      BrowserWindow.getAllWindows()[0]?.close();
      setTimeout(() => {
        void new BrowserWindow({ show: false });
        void (globalThis as unknown as { testbedOpen(page: string): Promise<void> }).testbedOpen('controls.html');
      }, 300);
    });
    await waiting;
  });

  test('fails a wait on a dialog that opens under it', async ({ context }) => {
    const started = Date.now();
    const waiting = failure(expect(context.electron).toHaveTitle('Never', { timeout: 10_000 }));
    await context.electron.activeWindow().evaluate(() => {
      setTimeout(() => (globalThis as unknown as { confirm(message: string): boolean }).confirm('Later?'), 0);
    });
    expect(String(await waiting)).toContain('unhandled confirm dialog: Later?');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test('says a crashed window\'s title and classes cannot be read, and reads the title again once the app reloads it', async ({ context }) => {
    const started = Date.now();
    const waiting = failure(expect(context.electron).not.toHaveTitle('Sign In', { timeout: 20_000 }));
    await context.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer());
    // The crash ends the wait that was running, and one that starts after it, each after a moment for a reload.
    expect(await waiting).toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('renderer crashed') });
    expect(await failure(expect(context.electron).toHaveTitle('Sign In', { timeout: 20_000 }))).toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('renderer crashed') });
    expect(Date.now() - started).toBeLessThan(10_000);
    // A class read goes through the same wait, and ends the same way.
    expect(await failure(expect(context.electron).toHaveClass(context.electron.locator('body'), 'x', { timeout: 20_000 }))).toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('renderer crashed') });
    // Reloaded, as the error says to: the wait goes on to the page that loads.
    await context.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.reload());
    await expect(context.electron).toHaveTitle('Sign In', { timeout: 5000 });
  });

  test('fails on a dialog that opens while the title is read', async ({ context }) => {
    await context.electron.activeWindow().evaluate(() => {
      const page = globalThis as unknown as { document: object; Document: { prototype: object }; confirm(message: string): boolean };
      const real = Object.getOwnPropertyDescriptor(page.Document.prototype, 'title');
      let asked = false;
      Object.defineProperty(page.document, 'title', {
        configurable: true,
        get() {
          if (!asked) {
            asked = true;
            page.confirm('During title read?');
          }
          return real?.get?.call(page.document) as string;
        },
      });
    });
    // The title is the one asked for, and the dialog its read opened is still this step's failure.
    expect(String(await failure(expect(context.electron).toHaveTitle('Sign In')))).toContain('unhandled confirm dialog: During title read?');
  });

  test('ends a wait at once when the app quits under it', async ({ context }) => {
    const started = Date.now();
    const waiting = failure(context.electron.waitForURL(/never\.html$/, { timeout: 20_000 }));
    await failure(context.electron.evaluate(({ app }) => app.quit()));
    expect(await waiting).toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test('waits for an element\'s class', async ({ screen, context }) => {
    await context.electron.evaluate(() => (globalThis as unknown as { testbedOpen: (page: string) => Promise<void> }).testbedOpen('controls.html'));
    await expect(screen.getByRole('heading', 'Controls')).toBeVisible();
    const scan = screen.getByTestId('glyph-button');
    await expect(context.electron).toHaveClass(context.electron.locator('i.glyph'), 'glyph');
    await expect(context.electron).toHaveClass(context.electron.locator('i.glyph'), /^gly/);
    await expect(context.electron).not.toHaveClass(scan, 'glyph');
    // An element with no class attribute has no class list, which the empty one does not match.
    expect(await failure(expect(context.electron).toHaveClass(scan, '', { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: no class attribute') });
    // It polls: the page sets the class a moment later.
    await context.electron.activeWindow().evaluate(() => {
      const page = globalThis as unknown as { document: { querySelector(selector: string): { className: string } } };
      setTimeout(() => {
        page.document.querySelector('[data-testid="glyph-button"]').className = 'dimmed  busy';
      }, 200);
    });
    await expect(context.electron).toHaveClass(scan, 'dimmed busy');
    // A string is the whole class list, not one of its classes.
    await expect(context.electron).not.toHaveClass(scan, 'dimmed');
    // A node that never comes is the assertion's failure; several are the locator's.
    expect(await failure(expect(context.electron).toHaveClass(context.electron.locator('.no-such'), 'x', { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: no node') });
    expect(await failure(expect(context.electron).toHaveClass(context.electron.locator('button'), 'x'))).toMatchObject({ code: 'LOCATOR_AMBIGUOUS' });
  });
});
