/** What a `desktop()` target adds to a test, as types only. */

import type { WindowContext, WindowScreen } from '@e2e-dev/core';
import type { Desktop } from './desktop.ts';

/** The members the engine's `extend` adds to a test's `context`. */
export interface DesktopContextMembers {
  /** The desktop itself rather than a control on screen: its windows, its keyboard, and quitting the app. */
  readonly desktop: Desktop;
}

/**
 * A desktop test's `context`: the app, with every window it has open as a
 * screen, and `desktop`. Without `create()`: a desktop worker serves one
 * context at a time.
 */
export type DesktopContext = Omit<WindowContext, 'create'> & DesktopContextMembers;

/** What a session on a `desktop()` target holds: `context` and `screen` typed with the window members. */
export interface DesktopFixtures {
  readonly context: DesktopContext;
  /** The app's first window, for the whole test. */
  readonly screen: WindowScreen;
  /**
   * The desktop itself, the same object as `context.desktop`.
   * @deprecated Use `context.desktop`.
   */
  readonly desktop: Desktop;
}
