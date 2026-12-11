/**
 * The keyboard and mouse of one window: the one a call names, else the
 * active one. The deprecated `electron` alias goes to the active window; a
 * screen's go to that screen's window.
 */

import { ConfigurationError, isSecret, keyLabel, rejectUnknownOptions, TestError, type EngineStepFactory } from '@e2e-dev/core/engine';
import { keyChord, sendWheel, typeKeys } from './actions.ts';
import { hasKey, type MouseButton } from './cdp/input.ts';
import { unsupported } from './errors.ts';
import { timeoutOption } from './fixture-arguments.ts';
import type { ElectronKeyboard, ElectronMouse, ElectronPressOptions, ElectronTypeOptions } from './fixtures.ts';
import type { ElectronSurface } from './surface.ts';

/** The input steps of `owner` (`context`, or `screen`), which names them in their failures and steps. */
export function inputMembers(surface: ElectronSurface, step: EngineStepFactory, owner: 'context' | 'screen'): { readonly keyboard: ElectronKeyboard; readonly mouse: ElectronMouse } {
  const mouseButton = (options: { readonly button?: MouseButton } | undefined): MouseButton => {
    const chosen = options?.button ?? 'left';
    if (chosen !== 'left' && chosen !== 'right' && chosen !== 'middle') throw new TestError('INVALID_ARGUMENT', `${owner}.mouse takes { button: 'left' | 'right' | 'middle' }`);
    return chosen;
  };
  const numbers = (call: string, ...values: readonly unknown[]): void => {
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new TestError('INVALID_ARGUMENT', `${owner}.mouse.${call} takes two numbers`);
  };
  const plainText = (value: unknown, method: string): string => {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', `${owner}.keyboard.${method} cannot take a secret: fill it into a field with locator.fill`);
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `${owner}.keyboard.${method} takes a string`);
    return value;
  };
  const pressLabel = (key: unknown, options?: ElectronPressOptions): string => `${keyLabel(key)}${typeof options === 'object' && options !== null && options.native === true ? ' (native)' : ''}`;
  const charsLabel = (value: unknown): string => `${typeof value === 'string' ? [...value].length : 0} chars`;
  /** Typing with a delay between keys, which asks for time on top of the action. */
  const paced = (options?: ElectronTypeOptions): boolean => {
    const delay = options?.delay;
    return typeof delay === 'number' && Number.isFinite(delay) && delay > 0;
  };
  const knownKey = (key: unknown, direction: 'down' | 'up'): void => {
    const name = plainText(key, direction);
    if (!hasKey(name)) throw unsupported(`the keyboard has no key ${JSON.stringify(name)}: name a key such as "Shift" or "Enter", or a character of a US keyboard`);
  };
  const holdKey = (direction: 'down' | 'up') =>
    step({ name: `${owner}.keyboard.${direction}`, label: keyLabel, launches: true, check: (key: string) => knownKey(key, direction) }, async (call, key: string) => {
      await surface.input(`keyboard.${direction}`, (window, budget) => budget.send(() => window.page.keyboard[direction](key)), call);
    });
  return {
    keyboard: {
      press: step<[key: string, options?: ElectronPressOptions], void>(
        {
          name: `${owner}.keyboard.press`, label: pressLabel, launches: true, timeout: (_key, options) => timeoutOption(options),
          check: (key, options) => {
            keyChord(plainText(key, 'press'));
            rejectUnknownOptions(`${owner}.keyboard.press`, options, ['native', 'timeout']);
            if (options?.native !== undefined && typeof options.native !== 'boolean') throw new TestError('INVALID_ARGUMENT', `${owner}.keyboard.press({ native }) takes a boolean`);
          },
        },
        async (call, key, options) => {
          await (options?.native === true ? surface.pressNativeKey(key, call) : surface.pressKey(key, call));
        },
      ),
      down: holdKey('down'),
      up: holdKey('up'),
      type: step<[text: string, options?: ElectronTypeOptions], void>(
        // A delay per character can outlast the action timeout: paced typing gets the test's.
        {
          name: `${owner}.keyboard.type`, label: charsLabel, launches: true, timeout: (_value, options) => timeoutOption(options) ?? (paced(options) ? 'test' : 'action'),
          check: (value, options) => {
            plainText(value, 'type');
            rejectUnknownOptions(`${owner}.keyboard.type`, options, ['delay', 'timeout']);
            const delay = options?.delay ?? 0;
            if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) throw new TestError('INVALID_ARGUMENT', `${owner}.keyboard.type({ delay }) takes a number of milliseconds`);
          },
        },
        async (call, value, options) => {
          const delay = options?.delay ?? 0;
          await surface.input('keyboard.type', (window, budget) => typeKeys(window, value, delay, budget), call);
        },
      ),
      insertText: step({ name: `${owner}.keyboard.insertText`, label: charsLabel, launches: true, check: (value: string) => void plainText(value, 'insertText') }, async (call, value: string) => {
        await surface.input('keyboard.insertText', (window, budget) => budget.send(() => window.page.keyboard.insertText(value)), call);
      }),
    },
    mouse: {
      move: step({ name: `${owner}.mouse.move`, launches: true, check: (x: number, y: number) => numbers('move(x, y)', x, y) }, async (call, x: number, y: number) => {
        await surface.input('mouse.move', (window, budget) => budget.send(() => window.page.mouse.move(x, y)), call);
      }),
      down: step({ name: `${owner}.mouse.down`, launches: true, check: (options?: { readonly button?: MouseButton }) => void mouseButton(options) }, async (call, options?: { readonly button?: MouseButton }) => {
        const pressed = mouseButton(options);
        await surface.input('mouse.down', (window, budget) => budget.send(() => window.page.mouse.down(pressed)), call);
      }),
      up: step({ name: `${owner}.mouse.up`, launches: true, check: (options?: { readonly button?: MouseButton }) => void mouseButton(options) }, async (call, options?: { readonly button?: MouseButton }) => {
        const released = mouseButton(options);
        await surface.input('mouse.up', (window, budget) => budget.send(() => window.page.mouse.up(released)), call);
      }),
      wheel: step({ name: `${owner}.mouse.wheel`, launches: true, check: (deltaX: number, deltaY: number) => numbers('wheel(deltaX, deltaY)', deltaX, deltaY) }, async (call, deltaX: number, deltaY: number) => {
        await surface.input('mouse.wheel', (window, budget) => sendWheel(budget, window, deltaX, deltaY), call);
      }),
    },
  };
}
