/**
 * One session over an in-memory engine with its handle open, for unit tests
 * of the session and what is built over it: the engine's worker is started
 * for the session alone, as a worker's first attempt would start it.
 */

import { tmpdir } from 'node:os';
import type { EngineHandle } from '@e2e-dev/core/lib/engine/index';
import { createEngineSession, type EngineSessionListeners } from '@e2e-dev/core/lib/engine/session';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';

export interface OpenEngineSessionOptions {
  /** The target the session reports for; default `fake`. */
  readonly targetName?: string;
  /** Where the session writes screenshots and moves videos; default the system temp directory. */
  readonly artifactsDir?: string;
  /** Whether the session keeps a trace, so the engine may report snapshots. */
  readonly traced?: boolean;
  /** A program's own ears on the handle. */
  readonly listeners?: EngineSessionListeners;
  /** Aborts the start and the open; default never. */
  readonly signal?: AbortSignal;
}

/** Starts `engine`'s worker and opens one session's handle on it. */
export async function openEngineSession(engine: EngineHandle, options: OpenEngineSessionOptions = {}): Promise<TargetSession> {
  const signal = options.signal ?? new AbortController().signal;
  const worker = await engine.start({ app: { declared: {} }, projectRoot: process.cwd(), headed: false, signal, onNotice: () => undefined });
  const { session, open } = createEngineSession({
    engine,
    targetName: options.targetName ?? 'fake',
    artifactsDir: options.artifactsDir ?? tmpdir(),
    ...(options.traced === undefined ? {} : { traced: options.traced }),
    ...(options.listeners === undefined ? {} : { listeners: options.listeners }),
  });
  await open(worker, { signal });
  return session;
}
