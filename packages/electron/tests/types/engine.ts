/** Compile-time assertions for the handle `electron()` returns. */
import { electron, test, type Electron, type ElectronScreen } from '../../src/index.ts';

// A literal platform keeps a config-typed `test` narrowing on `platform`: a
// `string` one would widen every target's `platform` to `string`.
void (electron().platform satisfies 'electron' | undefined);
void (electron().spiVersion satisfies 2);

test('a window the app opens on its own is a screen, waited for by title or URL', async ({ context }) => {
  const updates = await context.waitForScreen({ title: 'Updates', url: /updates\.html$/ });
  void (updates satisfies ElectronScreen);
  void (updates.reload() satisfies Promise<void>);
  void (updates.isActive() satisfies Promise<boolean>);
  void ((await context.screens())[0] satisfies ElectronScreen | undefined);
});

test('the app itself is `context.electron`, and no fixture of its own', async ({ context }) => {
  void (context.electron satisfies Electron);
  void (context.electron.userDataDir satisfies string);
  void (context.electron.launch({ launchArguments: ['--lang=de'] }) satisfies Promise<void>);
});

// @ts-expect-error the `electron` fixture is gone: the app is `context.electron`
test('no electron fixture', async ({ electron: removed }) => void removed);
