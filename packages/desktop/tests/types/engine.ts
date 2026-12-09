/** Compile-time assertions for the handle `desktop()` returns. */
import type { WindowScreen } from '@e2e-dev/core';
import { desktop, test, type Desktop, type DesktopFixtures } from '../../src/index.ts';

void (desktop().platform satisfies 'macos' | 'windows' | undefined);
void (desktop().spiVersion satisfies 2);

declare const fixtures: DesktopFixtures;
void (fixtures.context.screens() satisfies Promise<readonly WindowScreen[]>);
void (fixtures.context.waitForScreen({ title: 'Settings' }) satisfies Promise<WindowScreen>);
void (fixtures.context.desktop satisfies Desktop);
// @ts-expect-error a desktop worker serves one context at a time, so its context has no create().
void fixtures.context.create({ name: 'second' });
// @ts-expect-error the desktop is a member of context, not a fixture of its own.
void fixtures.desktop;
test('a desktop context has no create()', async ({ context }) => {
  await context.desktop.keyboard.press('Enter');
  await context.close();
  // @ts-expect-error the context a test gets is the engine's.
  await context.create({ name: 'second' });
});
