/** Sessions on one config file share each service until its last user closes. */

import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { NEVER_ABORTS } from '@e2e-dev/core/lib/internal/time';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import type { StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import type { ResolvedRunConfig, ResolvedService } from '../config/resolve-run.ts';
import type { ServerSpec } from '../config/server.ts';
import { SharedProcesses } from '../run/process-pool.ts';
import { mergeServices, startServices, type RunServices } from '../run/services.ts';

interface SessionStart {
  readonly config: ResolvedRunConfig;
  readonly signal: AbortSignal;
  readonly env: NodeJS.ProcessEnv;
  readonly notice?: StandaloneHostOptions['notice'];
}

type HeldService = RunServices & { readonly order: number };
type Failure = (cause: unknown) => void;

/**
 * What a `server()` spawns, so a session opened after its `args`, `env`, or
 * another spawn option was edited starts a fresh process rather than joining
 * the one the old options started. A function counts by its source. Knobs
 * that don't change the process (`log`, timeouts, `reuseExisting`) stay out,
 * as in the config digest.
 */
function spawnFingerprint(spec: ServerSpec | undefined): string | undefined {
  if (spec === undefined) return undefined;
  const { log: _log, startupTimeout: _startup, shutdownTimeout: _shutdown, reuseExisting: _reuse, ...spawned } = spec;
  return sha256Hex(JSON.stringify(spawned, (_key, value: unknown) => (typeof value === 'function' ? String(value) : value)));
}

/** Services can be shared across config edits, so release them in reverse of their actual start order. */
async function release(held: HeldService[], onFailure: Failure): Promise<void> {
  for (const part of held.splice(0).toSorted((a, b) => b.order - a.order)) {
    try {
      await part.stop(onFailure);
    } catch (cause) {
      onFailure(cause);
    }
  }
}

export class ServicePool {
  private readonly shared = new SharedProcesses<HeldService>();
  private started = 0;

  /** Acquire dependencies first so two concurrent opens never wait on each other's starts. */
  async start(file: string, services: readonly ResolvedService[], options: SessionStart, onFailure: Failure): Promise<RunServices> {
    const held: HeldService[] = [];
    try {
      for (const service of services) {
        held.push(await this.hold(file, service, options, options.signal));
      }
      const values = mergeServices(held.toSorted((a, b) => a.order - b.order));
      return { ...values, stop: (failure) => release(held, failure) };
    } catch (cause) {
      await release(held, onFailure);
      throw cause;
    }
  }

  /** Each service keeps its own holds on its dependencies until its shutdown finishes. */
  private hold(file: string, service: ResolvedService, options: SessionStart, signal: AbortSignal) {
    const { config, env, notice } = options;
    const cleanupFailed = (cause: unknown) => notice?.('service', `cleanup after a failed start: ${errorMessage(cause)}`, 'warning');
    const group = JSON.stringify([file, service.name]);
    const key = JSON.stringify([file, service.name, spawnFingerprint(service.server)]);
    return this.shared.acquire(key, async (scope, exited): Promise<HeldService> => {
      const needed: HeldService[] = [];
      const watching = new AbortController();
      try {
        for (const need of config.services) {
          if (!service.needs.includes(need.name)) continue;
          const dependency = await this.hold(file, need, options, scope);
          needed.push(dependency);
          if (dependency.exited.aborted) exited();
          else dependency.exited.addEventListener('abort', exited, { once: true, signal: watching.signal });
        }

        const order = ++this.started;
        // A second interrupt ends the session host process immediately.
        const started = await startServices([service], {
          signal: scope,
          force: NEVER_ABORTS,
          ready: (name, ms) => notice?.('service', `"${name}" started in ${ms} ms`),
          stopFailed: cleanupFailed,
          registry: config,
          needed: mergeServices(needed),
          runtime: {
            projectRoot: config.projectRoot,
            ci: config.ci,
            env,
            notice: (message) => notice?.('service', processSecrets.redact(message)),
            onUnexpectedExit: (_service, cause) => {
              exited();
              notice?.('service', processSecrets.redact(cause.message), 'warning');
            },
          },
        });

        // Both eviction and the last session release wait for the same stop and see its failures.
        let stopping: Promise<void> | undefined;
        const failures: unknown[] = [];
        const record = (cause: unknown) => failures.push(cause);
        const stop = async () => {
          watching.abort();
          try {
            await started.stop(record);
          } finally {
            await release(needed, record);
          }
        };
        return {
          ...started,
          order,
          async stop(onFailure) {
            await (stopping ??= stop());
            for (const cause of failures) onFailure(cause);
          },
        };
      } catch (cause) {
        watching.abort();
        await release(needed, cleanupFailed);
        throw cause;
      }
    }, signal, group);
  }

  /** Wait for abandoned starts and any stops they trigger. */
  drained(): Promise<void> {
    return this.shared.drained();
  }
}
