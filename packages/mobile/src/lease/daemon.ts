import { createAgentDeviceClient, stopDaemon, type DaemonStopReport, type ensureDaemon, type LeaseAllocateOptions, type LeaseScopedOptions } from 'agent-device';
import type { AgentDeviceHost } from '../local-host.ts';
import { field } from './package.ts';
import { leaseSession } from './session.ts';

/** The daemon `ensureDaemon` started for one lease. */
export type LeaseDaemon = Awaited<ReturnType<typeof ensureDaemon>>;

/** What a lease's daemon granted. */
interface LeaseGrant {
  leaseId: string;
  tenantId: string;
  runId: string;
  retainOnClose: boolean;
}

/**
 * Allocates a lease from the daemon on `daemon.stateDir`. Not cancellable: an
 * interrupted allocation can still grant a lease, which the caller then releases.
 */
export async function allocateLease(daemon: LeaseDaemon, host: AgentDeviceHost, options: LeaseAllocateOptions): Promise<LeaseGrant> {
  const { stateDir } = daemon;
  const lease = await createAgentDeviceClient({ stateDir, session: leaseSession(stateDir) }, { host }).leases.allocate(options);
  return { leaseId: lease.leaseId, tenantId: lease.tenantId, runId: lease.runId, retainOnClose: lease.retainOnClose === true };
}

/** Options for {@link stopLeaseDaemon} and {@link assertSessionsEnded}. */
export interface StopLeaseDaemonOptions {
  /** True when `leases.release` already confirmed the daemon ended the lease's session. */
  readonly sessionEnded?: boolean;
}

/** Error thrown when `leases.release` ran provider teardown and the cloud service rejected or warned on it. */
export class ProviderReleaseWarningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderReleaseWarningError';
  }
}

/**
 * Releases `scope` on an already running daemon without starting or replacing
 * one, and returns whether the daemon confirmed it removed the lease record
 * without provider cleanup warnings.
 */
export async function releaseLease(stateDir: string, host: AgentDeviceHost, scope: LeaseScopedOptions, signal: AbortSignal): Promise<boolean> {
  const client = createAgentDeviceClient({ stateDir, session: leaseSession(stateDir) }, { host });
  const { released, provider } = await client.leases.release({ ...scope, signal });
  const warnings = releaseWarnings(provider);
  if (warnings.length > 0) throw new ProviderReleaseWarningError(warnings.join('; '));
  return released;
}

/** The provider teardown result `leases.release` reports. */
type ReleasedProvider = Awaited<ReturnType<ReturnType<typeof createAgentDeviceClient>['leases']['release']>>['provider'];

function releaseWarnings(provider: ReleasedProvider): string[] {
  const raw = field(provider, 'warnings');
  if (!Array.isArray(raw)) return [];
  const messages: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.length > 0) {
      messages.push(entry);
      continue;
    }
    const message = field(entry, 'message');
    if (typeof message !== 'string' || message.length === 0) continue;
    const code = field(entry, 'code');
    messages.push(typeof code === 'string' && code.length > 0 ? `${code}: ${message}` : message);
  }
  return messages;
}

/**
 * Stops the lease's daemon, which releases its leases and so ends their
 * sessions at the service, and throws unless it confirms they ended. `leaseId`
 * is the lease the daemon granted, when it granted one.
 */
export async function stopLeaseDaemon(
  daemon: LeaseDaemon,
  host: AgentDeviceHost,
  leaseId: string | undefined,
  label: string,
  signal: AbortSignal,
  options?: StopLeaseDaemonOptions,
): Promise<void> {
  assertSessionsEnded(await stopDaemon(daemon, { clean: true, host, signal }), leaseId, label, options);
}

/**
 * Throws unless the stop report says every session ended.
 * A forced stop or a lost shutdown report comes back as `status: 'unknown'`
 * with `pending: null`: the session may still be running, and billed.
 *
 * A granted lease also needs the report to list it as released, unless
 * `options.sessionEnded` confirms an earlier `leases.release` call already
 * ended it. When the granting daemon is gone (`mode: 'not-running'`, also when
 * a successor runs on the state directory), nothing confirms its session
 * ended, which may still be open. Without `leaseId`, before anything was
 * granted, such a report means there is nothing to release.
 */
export function assertSessionsEnded(
  report: DaemonStopReport,
  leaseId: string | undefined,
  label: string,
  options?: StopLeaseDaemonOptions,
): void {
  const sessionEnded = options?.sessionEnded === true;
  const detail = report.warnings.length === 0 ? '' : `: ${report.warnings.join(' ')}`;
  if (report.mode === 'not-running') {
    if (leaseId === undefined || sessionEnded) return;
    throw new Error(`agent-device found no daemon running for lease ${leaseId}, so nothing confirms its ${label} session ended${detail}`);
  }
  const { pending, status, released } = report.providerReleases;
  if (pending !== null && pending.length > 0) throw new Error(`agent-device stopped without ending ${pending.length} ${label} session(s)`);
  // If `leases.release` already ended the session, a Windows stop may still lack a shutdown report (`status: 'unknown'`).
  if (!(status === 'completed' && pending !== null) && !(sessionEnded && status === 'unknown')) {
    throw new Error(`agent-device could not confirm its ${label} sessions ended${detail}`);
  }
  if (leaseId === undefined || sessionEnded) return;
  if (released.some((entry) => entry.leaseId === leaseId)) return;
  throw new Error(`agent-device stopped without listing lease ${leaseId} as released, so nothing confirms its ${label} session ended`);
}
