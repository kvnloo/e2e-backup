/** What a `mobile()` target adds to a test's fixtures, as types only. */

import type { ActionOptions, Context, Keyboard, Locator, Screen } from '@e2e-dev/core';
import type { Device, MobileMetadata } from './device.ts';
import type { MobileContextMembers } from './engine.ts';
import type { MobilePlatform } from './options.ts';

/** The keyboard of a phone's screen: the on-screen one can be put away, and read. */
export interface MobileKeyboard extends Keyboard {
  /** Hides the on-screen keyboard. Does nothing when none is shown. */
  dismiss(options?: ActionOptions): Promise<void>;
  /**
   * Whether the soft keyboard is on screen, from a capture (taken again,
   * within the action timeout, while the keyboard is still moving): what
   * agent-device reported for it (a visibility probe, a measured or derived
   * keyboard frame, or proof that there is none), else the keyboard or a key
   * drawn on screen in the accessibility tree (the suggestion strip alone,
   * as with a hardware keyboard, is not one). Only agent-device's proof
   * answers `false`. Fails when the capture cannot answer: `ENGINE_FAILURE`
   * while the keyboard is moving or the tree is still incomplete,
   * `UNSUPPORTED_CAPABILITY` when agent-device did not prove the keyboard
   * absent and the tree lists none. It reads the screen as it is now, so
   * right after an action that opens or closes the keyboard, poll it with
   * `expect.poll`. A poll reads again after any error: an `ENGINE_FAILURE`
   * clears once the keyboard settles, while an `UNSUPPORTED_CAPABILITY`
   * that lasts (a provider that cannot read the keyboard at all) makes the
   * poll wait out its whole timeout before it fails.
   * Changes nothing on the device.
   */
  isShown(): Promise<boolean>;
}

/** What a mobile target adds to `screen`: agent-device selectors, and `keyboard.isShown`. */
export interface MobileScreenMembers {
  /**
   * A locator from an agent-device selector (`'id=SW_VERSION_SPECIFIER'`,
   * `'role=text label="26.2"'`), for nodes the closed `screen` query
   * vocabulary cannot name. Same polling and strictness as any locator.
   */
  locator(selector: string): Locator;
  readonly keyboard: MobileKeyboard;
}

/** `screen` on a mobile target: the app on the device. */
export interface MobileScreen extends Screen, MobileScreenMembers {
  readonly keyboard: MobileKeyboard;
}

/**
 * `context` on a mobile target: the app on one device, with its one screen
 * and deterministic device management on that device flat on it:
 * `context.setLocale()`, `context.installApp()`. `metadata` names the
 * device. `create()` makes another context on another free device of the
 * target's pool.
 */
export interface MobileContext<Platform extends MobilePlatform = MobilePlatform> extends Context<Platform, MobileMetadata>, MobileContextMembers {
  readonly metadata: MobileMetadata;
  readonly screen: MobileScreen;
}

/** The fixtures a test on a `mobile()` target reads with mobile types: its `context` and `screen`. */
export interface MobileFixtures {
  readonly context: MobileContext;
  readonly screen: MobileScreen;
  /**
   * Deterministic device management on the context's device.
   * @deprecated Use `context.<method>()` directly, such as `context.setLocale()`.
   */
  readonly device: Device;
}
