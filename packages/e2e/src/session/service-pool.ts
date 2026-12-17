import { errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { NEVER_ABORTS } from '@e2e-dev/core/lib/internal/time';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import type { StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import type { ResolvedRunConfig, ResolvedService } from '../config/resolve-run.ts';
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

  async start(file: string, services: readonly ResolvedService[], options: SessionStart, onFailure: Failure): Promise<RunServices> {
    const held: HeldService[] = [];
    const exits = new Map<string, AbortSignal>();
    try {
      for (const service of services) {
        const part = await this.hold(file, service, options, options.signal);
        held.push(part);
        exits.set(service.name, part.exited);
      }

      for (const [name, exited] of exits) {
        if (exited.aborted) {
          throw new InfrastructureError('APP_UNREACHABLE', `service "${name}" stopped while the session started its services: ${errorMessage(exited.reason)}`, { cause: exited.reason });
        }
      }

      const values = mergeServices(held.toSorted((a, b) => a.order - b.order));
      return { ...values, stop: (failure) => release(held, failure) };
    } catch (cause) {
      await release(held, onFailure);
      throw cause;
    }
  }

  private hold(file: string, service: ResolvedService, options: SessionStart, signal: AbortSignal) {
    const { config, env, notice } = options;
    const cleanupFailed = (cause: unknown) => notice?.('service', `cleanup after a failed start: ${errorMessage(cause)}`, 'warning');
    const key = JSON.stringify([file, service.name]);
    return this.shared.acquire(key, async (scope, exited): Promise<HeldService> => {
      const needed: HeldService[] = [];
      const watching = new AbortController();
      try {
        for (const need of config.services) {
          if (!service.needs.includes(need.name)) continue;
          const dependency = await this.hold(file, need, options, scope);
          needed.push(dependency);
          if (dependency.exited.aborted) exited(dependency.exited.reason);
          else dependency.exited.addEventListener('abort', () => exited(dependency.exited.reason), { once: true, signal: watching.signal });
        }

        const order = ++this.started;
        const started = await startServices([service], {
          signal: scope,
          force: NEVER_ABORTS,
          ready: (name, ms) => notice?.('service', `"${name}" started in ${ms} ms`),
          stopFailed: cleanupFailed,
          registry: config,
          needed: mergeServices(needed),
          projectRoot: config.projectRoot,
          env,
          notice: (message) => notice?.('service', processSecrets.redact(message)),
          failed: (_name, cause) => {
            exited(cause);
            notice?.('service', processSecrets.redact(cause.message), 'warning');
          },
        });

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
    }, signal);
  }

  drained(): Promise<void> {
    return this.shared.drained();
  }
}
