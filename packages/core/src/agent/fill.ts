import { hasCause } from '../internal/errors.ts';
import { isRuntimeHardStop, type ExecutorActions, type ExecutorTarget } from './executor.ts';

export async function fillWithKeyboardRecovery(
  fill: () => Promise<void>,
  actions: ExecutorActions,
  target: ExecutorTarget,
  value: string,
  keyboard: boolean,
  onKeyboardFallback?: (stage: 'before-tap' | 'after-tap') => void,
): Promise<'filled' | 'keyboard'> {
  try {
    await fill();
    return 'filled';
  } catch (cause) {
    if (!keyboard || isRuntimeHardStop(cause) || !isNotFillable(cause)) throw cause;
  }
  onKeyboardFallback?.('before-tap');
  await actions.tap(target);
  onKeyboardFallback?.('after-tap');
  await actions.typeText(value, { replace: false });
  return 'keyboard';
}

function isNotFillable(cause: unknown): boolean {
  return hasCause(
    cause,
    ({ code, message }) => code === 'NOT_ACTIONABLE' && typeof message === 'string' && /not an? <?(input|textarea)|not editable/i.test(message),
  );
}
