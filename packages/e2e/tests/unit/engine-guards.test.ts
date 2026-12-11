/**
 * The cancellation and cleanup primitives every engine wraps its calls in:
 * `raceAbort` never dispatches cancelled work and never leaks the rejection of
 * work it abandoned, and `withinCleanupBudget` never outlives its budget.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineError, raceAbort, withinCleanupBudget } from '@e2e-dev/core/lib/engine/index';

afterEach(() => {
  vi.useRealTimers();
});

describe('raceAbort', () => {
  it('refuses an already-aborted signal before dispatching the work', async () => {
    const controller = new AbortController();
    controller.abort();
    const work = vi.fn(async () => 'ran');
    await expect(raceAbort(work, controller.signal, 'call')).rejects.toMatchObject({
      code: 'CANCELLED',
      message: 'call cancelled',
      retryable: false,
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('abandons pending work at abort and absorbs its late rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const controller = new AbortController();
      let reject!: (cause: unknown) => void;
      const abandoned = new Promise<never>((_resolve, r) => {
        reject = r;
      });
      const raced = raceAbort(abandoned, controller.signal, 'call');
      controller.abort();
      await expect(raced).rejects.toMatchObject({ code: 'CANCELLED' });
      reject(new Error('late'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('keeps an abort with a timeout reason an OPERATION_TIMEOUT, and a bare abort a cancellation', async () => {
    const pending = (): Promise<never> => new Promise<never>(() => undefined);
    const timedOut = new AbortController();
    const reason = new EngineError('OPERATION_TIMEOUT', 'the budget ran out', { retryable: false });
    const raced = raceAbort(pending(), timedOut.signal, 'call');
    timedOut.abort(reason);
    await expect(raced).rejects.toBe(reason);
    await expect(raceAbort(pending, timedOut.signal, 'call')).rejects.toBe(reason);

    // A timeout from another copy of the contract is wrapped as this copy's, with the reason as its cause.
    const foreign = Object.assign(new Error('the budget ran out'), { name: 'EngineError', code: 'OPERATION_TIMEOUT', retryable: false });
    const foreignTimeout = new AbortController();
    foreignTimeout.abort(foreign);
    const wrapped = await raceAbort(pending, foreignTimeout.signal, 'call').catch((cause: unknown) => cause);
    expect(wrapped).toBeInstanceOf(EngineError);
    expect(wrapped).toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'call timed out', retryable: false, cause: foreign });

    const cancelled = new AbortController();
    cancelled.abort(new Error('the test ended'));
    await expect(raceAbort(pending, cancelled.signal, 'call')).rejects.toMatchObject({ code: 'CANCELLED', message: 'call cancelled' });

    // Standard AbortSignal.timeout() aborts with a DOMException named TimeoutError.
    const nativeTimeout = await raceAbort(pending, AbortSignal.timeout(5), 'call').catch((cause: unknown) => cause);
    expect(nativeTimeout).toBeInstanceOf(EngineError);
    expect(nativeTimeout).toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'call timed out', retryable: false });
  });
});

describe('withinCleanupBudget', () => {
  it('resolves when the work fails, without rethrowing', async () => {
    const budget = { signal: new AbortController().signal, timeoutMs: 1_000 };
    await expect(withinCleanupBudget(Promise.reject(new Error('close failed')), budget)).resolves.toBeUndefined();
  });

  it('resolves at abort while the work still hangs', async () => {
    const controller = new AbortController();
    const waiting = withinCleanupBudget(new Promise<never>(() => undefined), { signal: controller.signal, timeoutMs: 60_000 });
    controller.abort();
    await expect(waiting).resolves.toBeUndefined();
  });

  it('resolves once the budget elapses while the work still hangs, and not before', async () => {
    vi.useFakeTimers();
    let settled = false;
    void withinCleanupBudget(new Promise<never>(() => undefined), { signal: new AbortController().signal, timeoutMs: 500 }).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
  });
});
