import { createAgentDeviceClient, type LeaseScopedOptions } from 'agent-device';
import type { AgentDeviceHost } from '../local-host.ts';
import { leaseSession } from './session.ts';

export const LEASE_TTL_MS = 60_000;

/**
 * Renews the lease on the daemon in `stateDir` every 20 s until the returned
 * function stops it; session retention alone does not prevent expiry. `host`
 * must select no remote daemon (see `localHost`).
 */
export async function startHeartbeat(stateDir: string, scope: LeaseScopedOptions, host: AgentDeviceHost, log: (line: string) => void): Promise<() => Promise<void>> {
  const client = createAgentDeviceClient({ stateDir, session: leaseSession(stateDir) }, { host });
  const controller = new AbortController();
  const beat = () => client.leases.heartbeat({ ...scope, ttlMs: LEASE_TTL_MS, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
  await beat();
  let pending: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout;
  const schedule = () => {
    timer = setTimeout(() => {
      pending = beat().then(() => {}, (error: unknown) => {
        if (controller.signal.aborted) return;
        try {
          log(`lease ${scope.leaseId}: renewal failed: ${error instanceof Error ? error.message : String(error)}`);
        } catch {
          // The run's log may be closed by now.
        }
      }).finally(() => { if (!controller.signal.aborted) schedule(); });
    }, 20_000);
    timer.unref();
  };
  schedule();
  return async () => {
    controller.abort();
    clearTimeout(timer);
    await pending;
  };
}
