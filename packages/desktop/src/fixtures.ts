/** What a `desktop()` target adds to a test, as types only. */

import type { App, DeprecatedAppMembers, WindowContext, WindowScreen } from '@e2e-dev/core';
import type { EngineExtension } from '@e2e-dev/core/engine';
import type { Desktop, DesktopMetadata } from './desktop.ts';
import type { DesktopPlatform } from './options.ts';

/** What the engine's `extend` adds to a test's `context`, flat: nothing. Its windows are screens, the keyboard is `screen.keyboard`, and the app opens and quits with `app.open()` and `app.close()`. */
export type DesktopContextMembers = {};

/** What a desktop handle's `extend` returns, as the `desktop()` engine's type carries it. */
export type DesktopExtension = EngineExtension<
  DesktopContextMembers,
  DesktopMetadata,
  {
    /** @deprecated Use `app` and `screen` instead, such as `app.close()` and `screen.keyboard`. */
    readonly desktop: Desktop;
  },
  {},
  true
>;

/**
 * A desktop test's `context`: the app, with every window it has open as a
 * screen, launched with `app.open()` and quit with `app.close()`.
 * Without `create()`: a desktop worker serves
 * one context at a time.
 */
export interface DesktopContext<Platform extends DesktopPlatform = DesktopPlatform> extends Omit<WindowContext<WindowScreen, Platform, DesktopMetadata>, 'create'>, DesktopContextMembers {
  readonly metadata: DesktopMetadata;
  readonly app: App;
}

/** What a session on a `desktop()` target holds: `context` and `screen` typed with the window members. */
export interface DesktopFixtures {
  readonly app: App & DeprecatedAppMembers;
  readonly context: DesktopContext;
  /** The app's first window, for the whole test. */
  readonly screen: WindowScreen;
  /**
   * The desktop itself. `desktop.platform` is `context.platform`.
   * @deprecated Use `app` and `screen` directly, such as `app.close()` and `screen.keyboard`.
   */
  readonly desktop: Desktop;
}
