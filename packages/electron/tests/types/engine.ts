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

test('what the app does is flat on context', async ({ context }) => {
  void (context satisfies ElectronContextMembers);
  // @ts-expect-error deprecated on arrival: `context.screens()` replaces it, so only the deprecated `electron` has it
  void context.windows();
  // @ts-expect-error a CSS locator queries one window: `screen.locator()`
  void context.locator('#id');
  void (context.userDataDir satisfies string);
  void (context.restart({ launchArguments: ['--lang=de'] }) satisfies Promise<void>);
  // @ts-expect-error restart takes Electron's launch options
  void context.restart({ bogus: true });
  // @ts-expect-error `context.restart(options)` replaces it
  void context.launch();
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
  void (alias.evaluate === context.evaluate);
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

// A context `launch()` opens restarts with Electron's launch options too, and only those.
export async function launchedRestart(): Promise<void> {
  const context = await launch(electron());
  await context.restart();
  await context.restart({ launchArguments: ['--lang=de'] });
  // @ts-expect-error restart takes Electron's launch options
  await context.restart({ bogus: true });
}
