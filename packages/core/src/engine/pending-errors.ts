/**
 * The failures a handle reported as `error` events, on their way to the step
 * they fail. One reported while an engine step that verifies runs (an
 * assertion, `waitForURL`) aborts that step's call, so its wait ends at once
 * and it fails with the reported error, even when its read matched. Any
 * other waits for the next step that enters the handle, or for the settle:
 * an action that opened a dialog (`evaluate('confirm()')`) still answers
 * what the dialog's dismissal gave it.
 */

import { asEngineError } from '../internal/errors.ts';
import { EngineError, type EngineCall } from './contract.ts';

/** Failures held for a step or the settle, at most; past it the rest are dropped, so a handler that throws on every event cannot grow the queue without bound. */
export const MAX_UNSETTLED = 16;

/** One step that runs now: its own call's signal, and what aborts the call it hands the engine when a failure is reported. */
interface RunningStep {
  readonly given: AbortSignal;
  readonly reported: AbortController;
}

/**
 * `error` as a step throws it: a retryable engine error goes out with its
 * code and message but never retryable, so a retry loop (a locator's, or a
 * screen listing's) cannot catch it, retry, and lose a background failure.
 */
function delivered(error: unknown): unknown {
  const engineError = asEngineError(error);
  if (engineError?.retryable !== true) return error;
  return new EngineError(engineError.code, engineError.message, { retryable: false, cause: error });
}

export class PendingErrors {
  /** Failures no step threw yet, oldest first. */
  private readonly queue: unknown[] = [];
  /** The engine steps that verify, running now, oldest first. */
  private readonly running = new Set<RunningStep>();

  /**
   * Takes one failure the handle reported. The oldest running step that
   * verifies, and was neither given up on nor handed a failure already,
   * fails with it; with no such step it waits in the queue.
   */
  report(error: unknown): void {
    for (const step of this.running) {
      if (step.given.aborted || step.reported.signal.aborted) continue;
      step.reported.abort(error);
      return;
    }
    if (this.queue.length < MAX_UNSETTLED) this.queue.push(error);
  }

  /** Throws the oldest failure no step threw yet, if any. */
  throwFirst(): void {
    if (this.queue.length > 0) throw delivered(this.queue.shift());
  }

  /**
   * Throws a pending failure in place of the `cause` a step's call failed
   * with: one reported while the call ran is its cause, as a route handler
   * that failed aborts the request the call waited on. Not when the step was
   * given up on (`signal` aborted), where nothing would read it, nor over
   * `ACTION_MAY_HAVE_COMMITTED`, which must stay what tells the caller input
   * may have reached the app. Either way it stays queued.
   */
  throwOver(cause: unknown, signal: AbortSignal): void {
    if (signal.aborted || asEngineError(cause)?.code === 'ACTION_MAY_HAVE_COMMITTED') return;
    this.throwFirst();
  }

  /** Empties the queue for the settle; the first failure, if any, is what went wrong and the rest its cascade. */
  drain(): { readonly error: unknown } | undefined {
    if (this.queue.length === 0) return undefined;
    const [error] = this.queue.splice(0);
    return { error };
  }

  /**
   * Runs one engine step. A pending failure is thrown before `run` starts,
   * and in place of `run`'s own failure (`throwOver`). In a step that
   * `verifies`, one reported while it runs aborts the call `run` was handed
   * and is thrown in place of whatever `run` ends with, success included, so
   * a wait ends at once and a read that matched while the app failed does
   * not pass.
   */
  async step<R>(call: EngineCall, run: (call: EngineCall) => Promise<R>, verifies: boolean): Promise<R> {
    this.throwFirst();
    if (!verifies) {
      try {
        return await run(call);
      } catch (cause) {
        this.throwOver(cause, call.signal);
        throw cause;
      }
    }
    const step: RunningStep = { given: call.signal, reported: new AbortController() };
    this.running.add(step);
    const { signal } = step.reported;
    let result: R;
    try {
      result = await run({ ...call, signal: AbortSignal.any([call.signal, signal]) });
    } catch (cause) {
      if (signal.aborted) this.handOn(signal.reason, call.signal);
      this.throwOver(cause, call.signal);
      throw cause;
    } finally {
      this.running.delete(step);
    }
    if (signal.aborted) this.handOn(signal.reason, call.signal);
    if (!call.signal.aborted) this.throwFirst();
    return result;
  }

  /** Throws the failure a step was handed; one given up on meanwhile leaves it first in the queue, for the next step or the settle. */
  private handOn(error: unknown, given: AbortSignal): void {
    if (!given.aborted) throw delivered(error);
    this.queue.unshift(error);
  }
}
