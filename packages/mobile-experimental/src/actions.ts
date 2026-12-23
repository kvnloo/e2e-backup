import type { LocatorActionKind, PointerAction, PointerActionKind, ViewportPoint } from '@e2e-dev/core/engine';
import type { OpenMobileDriver } from './driver.ts';
import { unsupported, type InputBudget } from './support.ts';

export const DEFAULT_LONG_PRESS_MS = 1_000;

const DEFAULT_SWIPE_MS = 300;

export const MAX_TAP_COUNT = 200;

export const DEVICE_ACTIONS: readonly LocatorActionKind[] = [
  'tap',
  'doubleTap',
  'multiTap',
  'longPress',
  'fill',
  'clear',
  'press',
  'check',
  'uncheck',
  'focus',
  'hover',
  'dragTo',
  'swipe',
  'scrollTo',
  'scrollIntoView',
];

export const DEVICE_POINTER_ACTIONS: readonly PointerActionKind[] = ['tap', 'doubleTap', 'longPress', 'swipeTo'];

export function pointerInteraction(driver: OpenMobileDriver, at: ViewportPoint, action: PointerAction, input: InputBudget): Promise<unknown> {
  const point = { x: at.x, y: at.y };
  switch (action.kind) {
    case 'tap':
      return input.send((call) => driver.tap({ point }, call));
    case 'doubleTap':
      return input.send((call) => driver.multiTap({ point, count: 2 }, call));
    case 'longPress': {
      const durationMs = action.durationMs ?? DEFAULT_LONG_PRESS_MS;
      return input.send((call) => driver.longPress({ point, durationMs }, call), durationMs);
    }
    case 'swipeTo': {
      const durationMs = action.durationMs ?? DEFAULT_SWIPE_MS;
      const to = { x: action.target.x, y: action.target.y };
      return input.swipe((call) => driver.swipe({ from: point, to, durationMs }, call), durationMs);
    }
    case 'secondaryTap':
    case 'hover':
    case 'dragTo':
    case 'swipe':
      throw unsupported(`a device surface cannot perform "${action.kind}" at a bare point`);
  }
}
