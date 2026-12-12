/** Cancellation with the engine error taxonomy and shared lifecycle mechanics. */
import { withAbort } from '../internal/time.ts';
import { EngineError, isTimeoutReason } from './contract.ts';

/**
 * Checks cancellation before dispatching a thunk, then abandons the wait on
 * abort. A signal aborted with a timeout reason rejects as
 * `OPERATION_TIMEOUT`, a branded runner error passes through, and any other
 * abort rejects as `CANCELLED`.
 */
export function raceAbort<T>(work: Promise<T> | (() => Promise<T>), signal: AbortSignal, label: string): Promise<T> {
  return withAbort(work, signal, () => abortReason(signal, label));
}

/** Maps an aborted signal's reason to an `OPERATION_TIMEOUT` or `CANCELLED` engine error. */
function abortReason(signal: AbortSignal, label: string): EngineError {
  const reason: unknown = signal.reason;
  if (isTimeoutReason(reason)) {
    if (reason instanceof EngineError) return reason;
    return new EngineError('OPERATION_TIMEOUT', `${label} timed out`, { retryable: false, cause: reason });
  }
  if (isDomTimeoutError(reason)) {
    return new EngineError('OPERATION_TIMEOUT', `${label} timed out`, { retryable: false, cause: reason });
  }
  return new EngineError('CANCELLED', `${label} cancelled`, { retryable: false });
}

/** `AbortSignal.timeout()` aborts with a `DOMException` named `TimeoutError`. */
function isDomTimeoutError(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { readonly name?: unknown }).name === 'TimeoutError';
}
