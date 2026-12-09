/**
 * The worker an `@e2e-dev/core` host, a hosted test runner, or the one-shot MCP
 * path keeps alive between attempts. What differs by kind is a
 * `WorkerPolicy`: `openCoreHost` here, the runner's kinds in
 * `standalone-kinds.ts`.
 */

import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { DebugTrace } from '../internal/debug.ts';
import { classifyError, InfrastructureError, serializeError, type SerializedError } from '../internal/errors.ts';
import { uuidv7 } from '../internal/ids.ts';
import { holdSecretRegistry } from '../secrets.ts';
import { EngineSessions, type EngineSessionsOptions } from './engine-sessions.ts';
import type { EngineSessionListeners } from '../engine/session.ts';
import type { AppProcesses } from './managed-process.ts';
import { outputLayout } from './output.ts';
import type { ProcessPool } from './process-pool.ts';
import { PreparedEngines, recordingNotices, startDeclaredProcesses, validateEngine, type ProcessHooks } from './provision.ts';
import { processSecrets } from './secrecy.ts';
import { SessionStore } from './sessions.ts';
import {
  launchAttempt, reserveAttempt, type AttemptPolicy, type AttemptReservation, type StandaloneAttempt, type StandaloneSessionOptions,
} from './standalone-attempt.ts';

export interface StandaloneHostOptions {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  /** The environment the target's app commands start with; an engine reads `process.env` itself. */
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly processes?: ProcessPool | undefined;
  /**
   * Service values passed to `app.command.env` as `services` and exposed by
   * the `services` fixture. Empty unless set.
   */
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  readonly notice?: (target: string, message: string, level?: 'info' | 'warning') => void;
  /** A program's own ears on each handle the worker opens; see `EngineSessionListeners`. */
  readonly listeners?: EngineSessionListeners | undefined;
  readonly debug?: DebugTrace;
  /** See `EngineSessionsOptions.holdSecrets`. */
  readonly holdSecrets?: ((release: () => void) => void) | undefined;
}

export interface StandaloneHost<Extra = unknown> {
  readonly runId: string;
  /** One attempt at a time: the next may open once the previous close settled. */
  openAttempt(options: StandaloneSessionOptions): Promise<StandaloneAttempt<Extra>>;
  close(): Promise<readonly SerializedError[]>;
}

/**
 * What a kind of worker adds: who holds the secret registry, and what runs
 * its sessions. Any number of workers may share one engine instance: each
 * drives its own worker scope (`Engine.start`).
 */
export interface WorkerPolicy<Sessions extends EngineSessions = EngineSessions, Extra = undefined> extends AttemptPolicy<Sessions, Extra> {
  /** Whether the worker holds the process secret registry, which the test runner's `secrets` read. */
  readonly holdsRegistry: boolean;
  /**
   * Another worker whose engine worker scope this one opens its handles on
   * (`EngineSessionsOptions.borrowed`): nothing is prepared or started for
   * this one, and its teardown leaves the scope to its owner.
   */
  readonly borrows?: EngineSessions;
  /** The worker's engine sessions, given where its results go. */
  sessions(options: EngineSessionsOptions & { readonly artifactsRoot: string }): Sessions;
}

/**
 * Where the worker is between attempts. `retired` follows an attempt whose
 * engine cleanup failed: its isolation is uncertain, so no later attempt may
 * reuse the worker.
 */
type WorkerState<Extra> =
  | { readonly phase: 'idle' }
  | { readonly phase: 'opening'; readonly pending: Promise<StandaloneAttempt<Extra>> }
  | { readonly phase: 'live'; readonly attempt: StandaloneAttempt<Extra> }
  | { readonly phase: 'retired' };

/**
 * An `@e2e-dev/core` host: a worker whose sessions publish no attempt to
 * `globalThis` and hold no process-wide secret registry, so any number of
 * hosts coexist in one process, on one engine instance or several. Its artifact
 * folders are named after `hostId`, never the target, whose name is the
 * platform an engine reports, and a platform can be a secret's value.
 */
export function openCoreHost(options: StandaloneHostOptions & { readonly hostId: string }): Promise<StandaloneHost> {
  return openWorker(options, {
    holdsRegistry: false,
    sessions: (sessionOptions) => new EngineSessions(sessionOptions),
    identity: (_worker, attemptId) => ({ testId: `core:${attemptId}`, segments: ['core', `host-${options.hostId}-${attemptId}`] }),
  });
}

/** Prepares, starts app processes, and starts one worker of the policy's kind. */
export async function openWorker<Sessions extends EngineSessions, Extra>(
  options: StandaloneHostOptions,
  policy: WorkerPolicy<Sessions, Extra>,
): Promise<StandaloneHost<Extra>> {
  const { config, target } = options;
  const hostEnd = new AbortController();
  const signal = AbortSignal.any([options.signal, hostEnd.signal]);
  const debug = options.debug ?? new DebugTrace(false);
  const notice = (targetName: string, message: string, level?: 'info' | 'warning'): void => {
    options.notice?.(processSecrets.redact(targetName), processSecrets.redact(message), level);
  };
  const runId = uuidv7();
  const grade = validateEngine(target);
  for (const message of recordingNotices([{ target, pairs: [] }], new Map([[target.name, grade]]))) notice(target.name, message);
  // A core host resolves its secrets against its own config alone: nothing reads the process registry.
  const releaseRegistry = policy.holdsRegistry ? holdSecretRegistry(config) : () => undefined;
  const engines = new PreparedEngines();
  const layout = outputLayout(config.output);
  const sessionStore = SessionStore.create(runId, layout.sessions);
  const errors: SerializedError[] = [];
  const failure = (cause: unknown): void => {
    errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  };
  let processes: AppProcesses | undefined;
  let executor: Sessions | undefined;
  let tearingDown: Promise<void> | undefined;
  /** Releases every owner once, whichever of host close or a retiring attempt gets there first. */
  const teardown = (): Promise<void> => {
    tearingDown ??= (async () => {
      try {
        await executor?.dispose();
        errors.push(...(executor?.collectedRunErrors().map((error) => error.error) ?? []));
      } catch (cause) { failure(cause); }
      try {
        await engines.dispose({ timeoutMs: config.cleanupTimeout, onFailure: failure });
      } catch (cause) { failure(cause); }
      try { await processes?.stop(failure); } catch (cause) { failure(cause); }
      try { sessionStore.cleanup(); } catch (cause) { failure(cause); }
      releaseRegistry();
    })();
    return tearingDown;
  };
  try {
    const workers = policy.borrows === undefined
      ? await engines.prepare(target, 1, { runId, projectRoot: config.projectRoot, signal, headed: options.headed, notice })
      : undefined;
    const hooks: ProcessHooks = {
      ci: config.ci,
      env: options.env,
      notice: (message: string) => notice('app', message),
      // A session on the dead process fails its next step; the notice says why, with recent output when the command sets `log`.
      commandExited: (_targets, cause) => notice('app', cause.message, 'warning'),
    };

    processes = await startDeclaredProcesses([target], config.projectRoot, hooks, signal, debug, { services: options.services, pool: options.processes });

    if (signal.aborted) {
      throw new InfrastructureError('CANCELLED', `opening a host on target "${target.name}" was cancelled`);
    }

    const worker = workers?.[0];
    executor = policy.sessions({
      config, target, runId, artifactsRoot: layout.results, sessionStore, headed: options.headed,
      ...(worker === undefined ? {} : { worker }),
      ...(policy.borrows === undefined ? {} : { borrowed: policy.borrows }),
      interruptSignal: signal, debug, services: options.services, holdSecrets: options.holdSecrets,
      events: { onNotice: (message) => notice(target.name, message), ...options.listeners },
    });

    await executor.startWorkerOnce();

    if (signal.aborted) {
      throw new InfrastructureError('CANCELLED', `opening a host on target "${target.name}" was cancelled`);
    }
  } catch (cause) {
    hostEnd.abort();
    await teardown();
    for (const error of errors) notice(target.name, error.message);
    throw cause;
  }
  const worker = { config, target, runId, executor, resultsDir: layout.results, debug, signal };
  let state: WorkerState<Extra> = { phase: 'idle' };
  let closing: Promise<readonly SerializedError[]> | undefined;

  /** Cancels a launch before awaiting it, then ends the attempt before disposing its worker. */
  const close = (): Promise<readonly SerializedError[]> => {
    closing ??= (async () => {
      hostEnd.abort();
      if (state.phase === 'opening') await state.pending.catch(() => undefined);
      if (state.phase === 'live') {
        try {
          errors.push(...await state.attempt.close());
        } catch (cause) { failure(cause); }
      }
      await teardown();
      return errors;
    })();
    return closing;
  };

  /** Reserves the attempt synchronously, before any engine work can run. */
  const openAttempt = (sessionOptions: StandaloneSessionOptions): Promise<StandaloneAttempt<Extra>> => {
    if (closing !== undefined || state.phase === 'retired') return Promise.reject(new InfrastructureError('WORKER_PROTOCOL', 'the e2e host is closed'));
    if (state.phase !== 'idle') return Promise.reject(new InfrastructureError('WORKER_PROTOCOL', 'the e2e host already has an opening, live, or closing session'));
    let reservation: AttemptReservation;
    try {
      reservation = reserveAttempt(worker, policy, sessionOptions);
    } catch (cause) { return Promise.reject(cause); }
    let launchRetires = false;
    const pending = launchAttempt(worker, policy, reservation, async ({ cleanup, launchErrors }) => {
      if (cleanup === 'complete') {
        state = { phase: 'idle' };
        return;
      }
      // Recorded before teardown counts its own failures, which alone decide engine reuse.
      errors.push(...launchErrors ?? []);
      // A failed launch stays opening until it releases publication, so close() waits for it.
      if (state.phase === 'opening') launchRetires = true;
      else state = { phase: 'retired' };
      hostEnd.abort();
      await teardown();
    }).then(
      (attempt) => {
        state = { phase: 'live', attempt };
        return attempt;
      },
      (cause: unknown) => {
        reservation.publication?.release();
        state = launchRetires ? { phase: 'retired' } : { phase: 'idle' };
        throw cause;
      },
    );
    state = { phase: 'opening', pending };
    return pending;
  };
  return { runId, openAttempt, close };
}
