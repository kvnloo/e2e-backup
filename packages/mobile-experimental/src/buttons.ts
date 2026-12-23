import { TestError } from '@e2e-dev/core/engine';
import type { HardwareButton } from './wire.ts';

const HARDWARE_BUTTONS = Object.keys({
  'volume-up': true,
  'volume-down': true,
  power: true,
} satisfies Record<HardwareButton, true>);

export function requireHardwareButton(button: unknown): asserts button is HardwareButton {
  if (typeof button === 'string' && HARDWARE_BUTTONS.includes(button)) return;
  throw new TestError('INVALID_ARGUMENT', `context.pressButton(${JSON.stringify(button)}): not a hardware button; press one of ${HARDWARE_BUTTONS.join(', ')}`);
}
