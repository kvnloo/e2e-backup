import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';
import { createAgentDeviceClient, type ensureDaemon, type LeaseScopedOptions } from 'agent-device';
import type { DeviceClientConfig } from '@e2e-dev/mobile';
import { leaseSession, type AgentDeviceHost } from '@e2e-dev/mobile/lease';

const exec = promisify(execFile);

/** The installed agent-device's version, read from its package without importing it. */
function installedVersion(): string {
  let directory = path.dirname(fileURLToPath(import.meta.resolve('agent-device')));
  while (true) {
    const file = path.join(directory, 'package.json');
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(file, 'utf8'));
    } catch { /* The entry may be several directories below its package. */ }
    if (isRecord(manifest) && manifest['name'] === 'agent-device') {
      const version = manifest['version'];
      if (typeof version !== 'string') throw new Error(`Cannot find the installed agent-device version: ${file} declares none`);
      return version;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error('Cannot find the installed agent-device package');
    directory = parent;
  }
}

/** A plain JSON object, not an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertDriverVersion(expected: string): void {
  const actual = installedVersion();
  if (actual !== expected) throw new Error(`@e2e-dev/limrun uses agent-device ${actual}, but @e2e-dev/mobile uses ${expected}. Install matching versions.`);
}

export async function assertAndroidTools(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  try {
    await exec('adb', ['version'], { env, signal });
  } catch (cause) {
    if (signal.aborted) throw signal.reason;
    throw new Error('Limrun Android requires the Android SDK Platform-Tools adb executable on PATH. The device still runs in Limrun.', { cause });
  }
}

/** What the engine binds a worker to: one Limrun instance's lease on its own daemon. */
interface LeaseBinding {
  /** The lease scope the engine creates its client with. No `session`: the engine rejects a lease that names one. */
  client: DeviceClientConfig;
  deviceId: string;
  installedApp?: string;
}

interface AttachRequest {
  runId: string;
  slot: number;
  platform: 'ios' | 'android';
  app?: string | undefined;
  appPath?: string | undefined;
}

/**
 * Allocates the instance's lease from the daemon on `daemon.stateDir`, and
 * installs `appPath` on it when the request has one. Resolves to the worker's
 * binding and the scope that renews the lease.
 */
export async function attach(daemon: Awaited<ReturnType<typeof ensureDaemon>>, host: AgentDeviceHost, request: AttachRequest, signal: AbortSignal): Promise<{ binding: LeaseBinding; scope: LeaseScopedOptions }> {
  const { runId, slot, platform, app, appPath } = request;
  const { stateDir } = daemon;
  const session = leaseSession(stateDir);
  const lease = await createAgentDeviceClient({ stateDir, session }, { host }).leases.allocate({
    tenant: 'e2e', runId, clientId: `worker-${slot}`, leaseBackend: `${platform}-instance`, leaseProvider: 'limrun', retainOnClose: true,
  });
  if (!lease.retainOnClose) throw new Error('agent-device did not retain the Limrun lease across session close');
  const scope = {
    tenant: lease.tenantId, runId: lease.runId, leaseId: lease.leaseId,
    leaseBackend: lease.backend, leaseProvider: 'limrun',
    ...(lease.deviceKey === undefined ? {} : { deviceKey: lease.deviceKey }),
    ...(lease.clientId === undefined ? {} : { clientId: lease.clientId }),
  };
  const client: DeviceClientConfig = { stateDir, ...scope };
  const binding: LeaseBinding = { client, deviceId: `limrun:${platform}:${lease.leaseId}` };
  signal.throwIfAborted();
  if (appPath !== undefined) {
    const device = createAgentDeviceClient({ ...client, session }, { host });
    const installed = await device.apps.install({ appPath, ...(platform === 'ios' ? { udid: binding.deviceId } : { serial: binding.deviceId }), ...(app === undefined ? {} : { app }), platform, signal });
    const id = installed.appId ?? installed.bundleId ?? installed.package ?? app;
    if (!id) throw new Error('Limrun installed the build but agent-device returned no app identifier');
    binding.installedApp = id;
  }
  return { binding, scope };
}
