/** One deadline for connection recovery and the operation it precedes. */
import { callAborted, Deadline, EngineError, isTimeoutReason, raceAbort, type EngineCall } from '@e2e-dev/core/engine';

export interface ConnectionBudget {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/**
 * How much sooner than an operation's deadline Playwright's own timeout
 * fires: its error names what blocked an action, or that the input was
 * already dispatched, and this lead lets that answer arrive before the
 * deadline does. The deadline is for the calls Playwright never answers: an
 * evaluate, which takes no timeout, and a point tap on a page whose renderer
 * is stuck in a script. A budget shorter than twice the
 * lead splits in half.
 */
const PLAYWRIGHT_TIMEOUT_LEAD_MS = 250;

/**
 * Whether the operation's deadline may end it. `test-code` is for an
 * operation that runs the test's own code (a download trigger): that code
 * keeps its own steps and their budgets, so the operation is not cut under
 * it, and only cancellation ends the wait.
 */
export type OperationBound = 'deadline' | 'test-code';

/**
 * Bounds one operation by its budget: a call still pending at the deadline
 * is abandoned as `OPERATION_TIMEOUT` instead of holding the test until its
 * own timeout. `remaining` hands `work` the time left before Playwright's
 * own timeout, the one to pass Playwright.
 */
export function withOperationDeadline<T>(
  budget: ConnectionBudget,
  label: string,
  work: (remaining: () => ConnectionBudget) => Promise<T>,
  bound: OperationBound = 'deadline',
): Promise<T> {
  if (bound === 'test-code') {
    const endsAt = Date.now() + budget.timeoutMs;
    return raceAbort(
      () => work(() => {
        if (budget.signal.aborted) throw callAborted(budget.signal, label);
        return { signal: budget.signal, timeoutMs: Math.max(1, endsAt - Date.now()) };
      }),
      budget.signal,
      label,
    );
  }
  return withConnectionBudget(budget, label, (remaining) =>
    work(() => {
      const current = remaining();
      const lead = Math.min(PLAYWRIGHT_TIMEOUT_LEAD_MS, current.timeoutMs / 2);
      return { signal: current.signal, timeoutMs: Math.ceil(current.timeoutMs - lead) };
    }),
  );
}

/** Bounds the entire transition, aborts abandoned work, and never grants a fresh dispatch budget. */
export async function withConnectionBudget<T>(
  budget: ConnectionBudget,
  label: string,
  work: (remaining: () => ConnectionBudget) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = AbortSignal.any([budget.signal, controller.signal]);
  const endsAt = Date.now() + budget.timeoutMs;
  const timeout = () => new EngineError('OPERATION_TIMEOUT', `${label} timed out`, { retryable: false });
  const timer = setTimeout(() => controller.abort(timeout()), Math.max(0, budget.timeoutMs));
  const remaining = (): ConnectionBudget => {
    if (signal.aborted) throw callAborted(signal, label);
    const timeoutMs = endsAt - Date.now();
    if (timeoutMs <= 0) {
      controller.abort(timeout());
      throw callAborted(signal, label);
    }
    return { signal, timeoutMs };
  };
  try {
    return await raceAbort(() => work(remaining), signal, label);
  } catch (cause) {
    if (budget.signal.aborted) throw callAborted(budget.signal, label);
    if (signal.aborted) throw callAborted(signal, label);
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

/** How much earlier than its call a wait inside it gives up, so it reports what it waited for rather than the step's bare timeout. */
const WAIT_MARGIN_MS = 250;

/** The deadline a wait inside a call of `timeoutMs` gives up at: a little before the call's own. */
export function waitDeadline(timeoutMs: number): Deadline {
  return new Deadline(Math.max(0, timeoutMs - Math.min(WAIT_MARGIN_MS, timeoutMs / 10)));
}

/**
 * Whether `call` ended because its own budget ran out, not because the test
 * was cancelled. Under load the call's timer can fire before the earlier
 * `waitDeadline` of a wait inside it, which then reports what it waited for
 * rather than a bare cancellation.
 */
export function callTimedOut(call: EngineCall): boolean {
  return call.signal.aborted && isTimeoutReason(call.signal.reason);
}

/** The timeout a call's options name, for a step whose budget they may set. */
export function timeoutOption(options: unknown): number | undefined {
  return typeof options === 'object' && options !== null ? (options as { readonly timeout?: number }).timeout : undefined;
}
