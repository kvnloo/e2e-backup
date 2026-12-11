/** Core's `screen.keyboard`: keys to whatever holds focus on the screen. */

import { ConfigurationError, TestError } from '../internal/errors.ts';
import { keyLabel } from '../internal/keys.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { isSecret } from '../secrets.ts';
import type { ActionOptions, Keyboard } from '../types.ts';
import type { ScreenContext } from './screen.ts';

/** The keyboard of a screen over `context`, each call a `keyboard.<method>` step. */
export function createKeyboard(context: ScreenContext): Keyboard {
  const { engine, steps } = context;
  return {
    // Async, so a refused argument rejects as a failed call does.
    type: async (text, options) => {
      if (isSecret(text)) throw new ConfigurationError('POLICY_DENIED', 'keyboard.type cannot take a secret: fill it into a field with locator.fill, which never types it as keystrokes');
      if (typeof text !== 'string') throw new TestError('INVALID_ARGUMENT', 'keyboard.type requires a string');
      rejectUnknownOptions('keyboard.type', options, ['timeout']);
      return steps.run('screen', 'keyboard.type', `${text.length} chars`, () => engine.typeText(text, options?.timeout));
    },
    press: async (key, options) => {
      if (isSecret(key)) throw new ConfigurationError('POLICY_DENIED', 'keyboard.press cannot take a secret: fill it into a field with locator.fill, which never types it as keystrokes');
      if (typeof key !== 'string') throw new TestError('INVALID_ARGUMENT', 'keyboard.press requires a key such as "Enter" or "Shift+Tab"');
      rejectUnknownOptions('keyboard.press', options, ['timeout']);
      return steps.run('screen', 'keyboard.press', keyLabel(key), () => engine.pressKey(key, options?.timeout));
    },
    // Only where the engine has an on-screen keyboard to hide; a device engine types it as part of its keyboard.
    ...(engine.session.verbs.has('dismissKeyboard')
      ? {
          dismiss: async (options?: ActionOptions): Promise<void> => {
            rejectUnknownOptions('keyboard.dismiss', options, ['timeout']);
            return steps.run('screen', 'keyboard.dismiss', '', () => engine.dismissKeyboard(options?.timeout));
          },
        }
      : {}),
  };
}
