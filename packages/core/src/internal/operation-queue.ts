import { AsyncLocalStorage } from 'node:async_hooks';
import { EngineError } from '../engine/contract.ts';
import { withAbort } from './time.ts';

/** Runs mutations in order, even when the caller stops waiting for one. */
export class OperationQueue {
  private chain: Promise<void> = Promise.resolve();
  private readonly owner = new AsyncLocalStorage<{ active: boolean }>();

  /** A cancelled waiter skips its turn. An operation already running keeps its turn until it settles. */
  run<T>(body: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.owner.getStore()?.active) {
      return Promise.reject(new EngineError('INVALID_STATE', 'an operation cannot wait on its own queue', { retryable: false }));
    }
    const cancelled = () => signal?.reason instanceof EngineError ? signal.reason : new EngineError('CANCELLED', 'operation cancelled', { retryable: false });
    const run = this.chain.then(async () => {
      if (signal?.aborted) throw cancelled();
      const turn = { active: true };
      try {
        return await this.owner.run(turn, body);
      } finally {
        turn.active = false;
      }
    });
    this.chain = run.then(() => undefined, () => undefined);
    return signal === undefined ? run : withAbort(run, signal, cancelled);
  }
}
