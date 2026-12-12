/**
 * Runs asynchronous operations in call order. A body must never enqueue
 * another operation on its own queue, which would wait behind its caller.
 */
export class OperationQueue {
  private chain: Promise<unknown> = Promise.resolve();

  /** Runs `body` after every operation queued before it, in call order. */
  run<T>(body: () => Promise<T>): Promise<T> {
    // The chain is always already settled-to-undefined, so failures propagate
    // to their own caller and never poison the queue.
    const run = this.chain.then(body);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
