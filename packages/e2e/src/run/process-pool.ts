import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { abortError, withAbort } from '@e2e-dev/core/lib/internal/time';

interface SharedProcess {
  stop(onFailure: (cause: unknown) => void): Promise<void>;
}

interface SharedEntry<Held extends SharedProcess> {
  users: number;
  readonly abandon: AbortController;
  readonly exit: AbortController;
  readonly started: Promise<Held>;
}

const gaveUp = (): Error => new InfrastructureError('CANCELLED', 'gave up waiting on a shared process start');

export class SharedProcesses<Held extends SharedProcess = SharedProcess> {
  private readonly entries = new Map<string, SharedEntry<Held>>();
  private readonly draining = new Map<string, Promise<unknown>>();

  async acquire(
    key: string,
    start: (signal: AbortSignal, exited: (cause: unknown) => void) => Promise<Held>,
    signal: AbortSignal,
  ): Promise<Held & { readonly exited: AbortSignal }> {
    if (signal.aborted) throw abortError(signal, gaveUp);
    let entry = this.entries.get(key);
    if (entry === undefined) {
      const drained = (this.draining.get(key) ?? Promise.resolve()).catch(() => undefined);
      const abandon = new AbortController();
      const created: SharedEntry<Held> = {
        users: 0,
        abandon,
        exit: new AbortController(),
        started: withAbort(drained, abandon.signal, gaveUp).then(async () => {
          try {
            return await start(abandon.signal, (cause) => this.exited(key, created, cause));
          } catch (cause) {
            this.forget(key, created);
            throw cause;
          }
        }),
      };
      created.started.catch(() => undefined);
      this.entries.set(key, created);
      entry = created;
    }
    const shared = entry;
    shared.users += 1;

    try {
      const processes = await withAbort(shared.started, signal, gaveUp);
      return { ...processes, exited: shared.exit.signal, stop: (onFailure) => this.release(key, shared, onFailure) };
    } catch (cause) {
      await this.release(key, shared, () => undefined).catch(() => undefined);
      throw cause;
    }
  }

  private async release(key: string, entry: SharedEntry<Held>, onFailure: Parameters<Held['stop']>[0]): Promise<void> {
    entry.users -= 1;

    if (entry.users > 0) {
      return;
    }

    this.forget(key, entry);
    entry.abandon.abort();

    const stopping = entry.started.then((held) => held.stop(onFailure), () => undefined);
    this.drain(key, stopping);
    await stopping;
  }

  private exited(key: string, entry: SharedEntry<Held>, cause: unknown): void {
    if (this.entries.get(key) !== entry) return;
    this.forget(key, entry);
    this.drain(key, entry.started.then((held) => held.stop(() => undefined), () => undefined));
    entry.exit.abort(cause);
  }

  private drain(key: string, work: Promise<unknown>): void {
    const prior = this.draining.get(key);
    const tracked = prior === undefined ? work : Promise.allSettled([prior, work]);
    this.draining.set(key, tracked);
    const clear = (): void => {
      if (this.draining.get(key) === tracked) this.draining.delete(key);
    };
    tracked.then(clear, clear);
  }

  async drained(): Promise<void> {
    while (this.draining.size > 0) await Promise.allSettled(this.draining.values());
  }

  private forget(key: string, entry: SharedEntry<Held>): void {
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }
}
