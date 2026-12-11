/** Compile-time assertions for the handle `electron()` returns. */
import { launch } from '@e2e-dev/core';
import { expect, test as baseTest } from 'e2e';
import { electron, test, type Electron, type ElectronContextMembers, type ElectronScreen } from '../../src/index.ts';

// A literal platform keeps a config-typed `test` narrowing on `platform`: a
// `string` one would widen every target's `platform` to `string`.
void (electron().platform satisfies 'electron' | undefined);

test('a window the app opens on its own is a screen, waited for by title or URL', async ({ context }) => {
  const updates = await context.waitForScreen({ title: 'Updates', url: /updates\.html$/ });
  void (updates satisfies ElectronScreen);
  void (updates.reload() satisfies Promise<void>);
  void (updates.isActive() satisfies Promise<boolean>);
  void ((await context.screens())[0] satisfies ElectronScreen | undefined);
});

test('the app is on app, its windows on screens, dialogs and downloads on context', async ({ app, context, screen }) => {
  void (context satisfies ElectronContextMembers);
  // @ts-expect-error deprecated on arrival: `context.screens()` replaces it, so only the deprecated `electron` has it
  void context.windows();
  // @ts-expect-error a CSS locator queries one window: `screen.locator()`
  void context.locator('#id');
  void (app.userDataDir satisfies string);
  void (context.app.userDataDir satisfies string);
  void (app.open({ launchArguments: ['--lang=de'], env: { A: '1' }, cwd: '.' }) satisfies Promise<void>);
  void (app.open({ restart: true }) satisfies Promise<void>);
  void (app.close() satisfies Promise<void>);
  void ((await app.evaluate((main) => main.app.getName())) satisfies string);
  void (app.menu.items() satisfies Promise<readonly unknown[]>);
  // @ts-expect-error open takes Electron's launch options
  void app.open({ bogus: true });
  // @ts-expect-error `app.open()` replaces it
  void context.launch();
  // @ts-expect-error `app.userDataDir` replaces it
  void context.userDataDir;
  // @ts-expect-error `app.evaluate()` replaces it
  void context.evaluate(() => 1);
  // @ts-expect-error `app.menu` replaces it
  void context.menu;
  // @ts-expect-error `screen.waitForURL()` replaces it
  void context.waitForURL('/');
  void (screen.waitForURL(/index/) satisfies Promise<void>);
  await expect(screen).toHaveURL(/index/);
  await expect(screen).not.toHaveTitle('Gone');
  // @ts-expect-error input goes to one window: `screen.keyboard` and `screen.mouse`
  void context.keyboard;
  void (context.platform satisfies 'electron');
  void (context.metadata.version satisfies string | undefined);
  await expect(context).toHaveTitle('Home');
  // @ts-expect-error the members are flat: there is no `context.electron`
  void context.electron;
});

test('the electron fixture keeps the same members, deprecated', async ({ electron: alias, context, screen }) => {
  void (alias satisfies Electron);
  void context;
  await alias.launch({ launchArguments: ['--lang=de'] });
  await alias.keyboard.type('a', { delay: 10 });
  await screen.keyboard.down('Shift');
  await screen.keyboard.insertText('ą');
  await screen.mouse.move(1, 2);
  await expect(alias).toHaveURL(/index/);
});

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => void context);
const electronConfig = { targets: [{ engine: electron() }] } as const;
const electronConfigTest = baseTest.extend<{}, {}, typeof electronConfig>();
electronConfigTest('reads the electron context', async ({ context }) => { await context.screens(); });
// @ts-expect-error context is a test fixture: a suite hook does not get it
electronConfigTest.beforeAll(({ context }) => void context);

// A context `launch()` opens opens the app with Electron's launch options too, and only those.
export async function launchedApp(): Promise<void> {
  const context = await launch(electron());
  await context.app.open();
  await context.app.close();
  await context.app.open({ launchArguments: ['--lang=de'] });
  void (context.app.userDataDir satisfies string);
  // @ts-expect-error open takes Electron's launch options
  await context.app.open({ bogus: true });
  await context.close();
}
