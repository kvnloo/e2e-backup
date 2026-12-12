import { AsyncLocalStorage } from 'node:async_hooks';
import { EngineError } from '../engine/contract.ts';
import { withAbort } from './time.ts';

interface QueueFrame {
  readonly queue: OperationQueue;
  active: boolean;
  readonly parent: QueueFrame | undefined;
}

// Node 22 propagates every enabled store on each async hop, even after its queue is gone.
const owner = new AsyncLocalStorage<QueueFrame>();

/** Runs mutations in order, even when the caller stops waiting for one. */
export class OperationQueue {
  private chain: Promise<void> = Promise.resolve();

  /** A cancelled waiter skips its turn. An operation already running keeps its turn until it settles. */
  run<T>(body: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const parent = owner.getStore();
    for (let frame = parent; frame !== undefined; frame = frame.parent) {
      if (frame.queue !== this || !frame.active) continue;
      return Promise.reject(new EngineError('INVALID_STATE', 'an operation cannot wait on its own queue', { retryable: false }));
    }
    const cancelled = () => signal?.reason instanceof EngineError ? signal.reason : new EngineError('CANCELLED', 'operation cancelled', { retryable: false });
    const run = this.chain.then(async () => {
      if (signal?.aborted) throw cancelled();
      const turn = { queue: this, active: true, parent };
      try {
        return await owner.run(turn, body);
      } finally {
        turn.active = false;
      }
    });
    this.chain = run.then(() => undefined, () => undefined);
    return signal === undefined ? run : withAbort(run, signal, cancelled);
  }
}
