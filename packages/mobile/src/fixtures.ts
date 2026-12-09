/** What a `mobile()` target adds to a test's fixtures, as types only. */

import type { ActionOptions, Context, Keyboard, Screen } from '@e2e-dev/core';
import type { Device } from './device.ts';

/** The keyboard of a phone's screen: the on-screen one can be put away. */
export interface MobileKeyboard extends Keyboard {
  /** Hides the on-screen keyboard. Does nothing when none is shown. */
  dismiss(options?: ActionOptions): Promise<void>;
}

/** `screen` on a mobile target: the app on the device. */
export interface MobileScreen extends Screen {
  readonly keyboard: MobileKeyboard;
}

/**
 * `context` on a mobile target: the app on one device, with its one screen
 * and the device itself. `create()` makes another context on another free
 * device of the target's pool.
 */
export interface MobileContext extends Context {
  readonly screen: MobileScreen;
  /** Deterministic device management on this context's device. */
  readonly device: Device;
}

/** The fixtures a test on a `mobile()` target reads with mobile types: its `context` and `screen`. */
export interface MobileFixtures {
  readonly context: MobileContext;
  readonly screen: MobileScreen;
  /**
   * Deterministic device management, the same object as `context.device`.
   * @deprecated Use `context.device`.
   */
  readonly device: Device;
}
