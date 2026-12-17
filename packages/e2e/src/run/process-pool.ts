/**
 * Shares what `e2e mcp` sessions start: `SharedProcesses` hands every session
 * that needs the same service one instance of it, so live sessions on one dev
 * server share it. The pool only decides whether a service is started or
 * reused; the session starts and stops it.
 */

import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { abortError, withAbort } from '@e2e-dev/core/lib/internal/time';

interface SharedProcess {
  stop(onFailure: (cause: unknown) => void): Promise<void>;
}

interface SharedEntry<Held extends SharedProcess> {
  /** Attempts that hold the process or still wait on its start. */
  users: number;
  /** Aborts the start once no attempt waits on it any more. */
  readonly abandon: AbortController;
  /** Notify dependent services after this entry has left the pool. */
  readonly exit: AbortController;
  readonly started: Promise<Held>;
  /** The key whose stops a fresh start waits for: the entry's own key unless the caller named a wider one. */
  readonly group: string;
}

/** What an attempt that stops waiting on a start fails with. */
const gaveUp = (): Error => new InfrastructureError('CANCELLED', 'gave up waiting on a shared process start');

/**
 * One instance per process across attempts: the first attempt that declares
 * one starts it, and it stops when the last attempt holding it releases it,
 * so closing one live session never takes the dev server out from under
 * another. A shared start outlives the attempt that began it while another
 * still waits on it, and is aborted once every attempt waiting on it gave up
 * (a cancelled request, a server shutting down), so a hung start never
 * leaves what it started behind; the next attempt starts it afresh. Its
 * notices and trace spans still go to the attempt that started it. An
 * attempt that arrives while a process stops starts a fresh one once the
 * stop is done, or once any stop in its `group` is, for keys that name
 * versions of one process. A process that exits on its own leaves the pool at once:
 * the attempts holding it keep their hold until they release it, and the
 * next attempt starts it afresh.
 */
export class SharedProcesses<Held extends SharedProcess = SharedProcess> {
  private readonly entries = new Map<string, SharedEntry<Held>>();
  /** Stops still running, and starts abandoned, by group. */
  private readonly draining = new Map<string, Promise<unknown>>();

  /** Keep a process until this caller releases it, including any start it shares with other callers. */
  async acquire(
    key: string,
    start: (signal: AbortSignal, exited: () => void) => Promise<Held>,
    signal: AbortSignal,
    group = key,
  ): Promise<Held & { readonly exited: AbortSignal }> {
    if (signal.aborted) throw abortError(signal, gaveUp);
    let entry = this.entries.get(key);
    if (entry === undefined) {
      // A stop that failed has still ended its process: the fresh start goes ahead.
      const drained = (this.draining.get(group) ?? Promise.resolve()).catch(() => undefined);
      const abandon = new AbortController();
      const created: SharedEntry<Held> = {
        users: 0,
        abandon,
        group,
        exit: new AbortController(),
        // Abandoned while an earlier stop still drains, it ends at once and starts nothing.
        started: withAbort(drained, abandon.signal, gaveUp).then(async () => {
          try {
            return await start(abandon.signal, () => this.exited(key, created));
          } catch (cause) {
            this.forget(key, created);
            throw cause;
          }
        }),
      };
      // An abandoned start settles without callers; keep the rejection handled.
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
      // Giving up is a release like any other, so a start that settled just as the abort won is still stopped.
      await this.release(key, shared, () => undefined).catch(() => undefined);
      throw cause;
    }
  }

  /**
   * Gives back one hold on `entry`. The last one aborts a start still
   * running, stops what it started, and keeps that stop in `draining` until
   * it is done.
   */
  private async release(key: string, entry: SharedEntry<Held>, onFailure: Parameters<Held['stop']>[0]): Promise<void> {
    entry.users -= 1;

    if (entry.users > 0) {
      return;
    }

    this.forget(key, entry);
    entry.abandon.abort();

    // A start that failed, or was abandoned before it began, left nothing to stop.
    const stopping = entry.started.then((held) => held.stop(onFailure), () => undefined);
    this.drain(entry.group, stopping);
    await stopping;
  }

  /**
   * Takes a process that exited on its own out of the pool, so the next
   * attempt starts it afresh rather than getting the dead one. Its holders
   * still release it. What is left of it, such as a child that outlived it,
   * is stopped now, and the fresh start waits for that.
   */
  private exited(key: string, entry: SharedEntry<Held>): void {
    if (this.entries.get(key) !== entry) return;
    this.forget(key, entry);
    // Its exit was reported when it happened; a failure to stop the remains has no attempt to report to.
    this.drain(entry.group, entry.started.then((held) => held.stop(() => undefined), () => undefined));
    entry.exit.abort();
  }

  /**
   * Keeps `work` in `draining` until it settles, together with any drain
   * already running for `group`: a process that exited can still be draining
   * when the fresh one that replaced it stops, and the next start waits for
   * both.
   */
  private drain(group: string, work: Promise<unknown>): void {
    const prior = this.draining.get(group);
    const tracked = prior === undefined ? work : Promise.allSettled([prior, work]);
    this.draining.set(group, tracked);
    const clear = (): void => {
      if (this.draining.get(group) === tracked) this.draining.delete(group);
    };
    tracked.then(clear, clear);
  }

  /**
   * Resolves once every stop still running, and every abandoned start's
   * cleanup, has finished, including ones that begin while it waits. A
   * server that is shutting down waits here so it doesn't exit while a
   * process or service is still being stopped.
   */
  async drained(): Promise<void> {
    // Each drain removes itself as it settles, unless a later drain has replaced it.
    while (this.draining.size > 0) await Promise.allSettled(this.draining.values());
  }

  /** Drops `entry` from the pool, unless a fresh start already took its key. */
  private forget(key: string, entry: SharedEntry<Held>): void {
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }
}
