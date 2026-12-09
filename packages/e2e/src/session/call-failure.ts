/**
 * Failure accounting for one tool call in a standalone session. The catalog's
 * grammar and `run_code` callbacks report a failure from inside the call, and
 * the call's own result or rejection may report it again, in either order;
 * the session's usage counts the call once.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ErrorCategory } from '@e2e-dev/core/lib/internal/errors';
import type { SessionUsage } from './usage.ts';

export interface CallFailureRecord {
  readonly code: string;
  readonly category: ErrorCategory;
}

/** One call's failure, so callbacks never share mutable state across calls. */
export class CallFailure {
  /** What a callback reported, the latest report winning. */
  current: CallFailureRecord | undefined;
  private counted = false;

  constructor(private readonly usage: SessionUsage) {}

  /** Runs `body` as this call, so the callbacks it triggers report here. */
  run<T>(body: () => Promise<T>): Promise<T> {
    return scope.run(this, body);
  }

  /** Counts the call as failed with `code`, unless it already counted. */
  count(code: string | undefined): void {
    if (this.counted) return;
    this.counted = true;
    this.usage.failed(code);
  }
}

const scope = new AsyncLocalStorage<CallFailure>();

/** Records a failure a catalog callback reported, for the call running now when there is one. */
export function reportCallFailure(usage: SessionUsage, failure: CallFailureRecord): void {
  const call = scope.getStore();
  if (call === undefined) {
    usage.failed(failure.code);
    return;
  }
  call.current = failure;
  call.count(failure.code);
}
