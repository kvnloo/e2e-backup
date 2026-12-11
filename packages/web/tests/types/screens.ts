/** Compile-time assertions for `context` and `screen` on a web target: each screen is a tab with its own page calls. */
import type { Locator } from 'e2e';
import { test, type WebContext, type WebScreen } from '../../src/index.ts';

test('a web test reads its tabs as screens', async ({ context, screen }) => {
  void (screen satisfies WebScreen);
  void (context satisfies WebContext);
  void (context.screen satisfies WebScreen);
  void ((await screen.url()) satisfies string);
  await screen.navigate('/settings', { timeout: 5_000 });
  await screen.navigate('/settings', { waitUntil: 'domcontentloaded', timeout: 5_000 });
  // @ts-expect-error goto is the deprecated browser's, not the screen's
  void screen.goto;
  await screen.back();
  await screen.forward({ timeout: 1_000 });
  await screen.reload();
  await screen.keyboard.press('Enter');
  await screen.keyboard.down('Shift');
  await screen.keyboard.up('Shift');
  await screen.mouse.move(1, 2);
  void ((await screen.screenshot('home')) satisfies string);
  void (context.baseUrl satisfies string);
  void ((await context.storage.get()) satisfies Blob);
  await context.restart();
  // @ts-expect-error a web context restarts with no options of its own
  void context.restart({ bogus: 1 });
  // @ts-expect-error navigation is on the screen
  void context.goto('/');
  // @ts-expect-error the keyboard is on the screen
  void context.keyboard;
  // @ts-expect-error the mouse is on the screen
  void context.mouse;
  void (screen.locator('#save', { within: screen.getByRole('form') }) satisfies Locator);
  void ((await screen.evaluate(() => document.title)) satisfies string);
  void ((await screen.evaluate((suffix: string) => document.title + suffix, '!')) satisfies string);

  const popup = await context.waitForScreen(() => screen.getByRole('link', 'Help').tap());
  void (popup satisfies WebScreen);
  void ((await context.waitForScreen({ title: 'Receipt', url: /\/receipt/ })) satisfies WebScreen);
  void (popup.isActive() satisfies Promise<boolean>);
  await popup.reload();
  void ((await popup.title()) satisfies string);
  await popup.close();
  const [first] = await context.screens({ title: /Help/ });
  void (first satisfies WebScreen | undefined);
  const blank = await context.newScreen();
  await blank.navigate('/');
  void ((await context.newScreen('/help')) satisfies WebScreen);
  await blank.activate();
});

test('a context a web test makes is a web context', { session: 'author', sessions: ['reviewer'] }, async ({ context }) => {
  const reviewer = await context.create({ name: 'reviewer', session: 'reviewer' });
  void (reviewer satisfies WebContext);
  void (reviewer.screen satisfies WebScreen);
  void ((await reviewer.newScreen()) satisfies WebScreen);
  void ((await reviewer.create({ name: 'third' })) satisfies WebContext);
  await reviewer.dispose();
  // @ts-expect-error A context needs a name.
  await context.create({ session: 'reviewer' });
  // @ts-expect-error sessions lists session names.
  test('lists sessions', { sessions: 'reviewer' }, async () => undefined);
});
