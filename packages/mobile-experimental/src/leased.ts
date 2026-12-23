import path from 'node:path';
import { callAborted, ConfigurationError, EngineError, isE2EError, raceAbort, type EngineDisposeOptions, type EngineProvisionResult } from '@e2e-dev/core/engine';
import { deviceLabel, RejectedField, slotBinding, type MobileResource, type PoolPrepareInfo, type SlotBinding } from './bindings.ts';
import { withDevice } from './connection.ts';
import { answered, message, runCommand } from './errors.ts';
import { isLink } from './links.ts';
import { obj } from './objects.ts';
import type { MobilePlatform } from './options.ts';
import { leaseFailure, type DeviceLease, type DeviceProvider, type DeviceReleaseContext } from './provider.ts';
import type { MobileRuntime } from './worker.ts';

export async function prepareLeased(runtime: MobileRuntime, provider: DeviceProvider, info: PoolPrepareInfo): Promise<EngineProvisionResult<MobileResource>> {
  const { platform } = runtime.options;
  const { runId, targetName, env, slots } = info;
  const log = (line: string): void => info.log(`${provider.name}: ${line}`);
  const appPath = info.app.appPath === undefined ? undefined : path.resolve(info.projectRoot, info.app.appPath);
  info.log(`leasing ${slots} ${platform} device(s) from ${provider.name}`);
  const held: DeviceLease[] = [];
  const failed = new AbortController();
  const acquireSignal = AbortSignal.any([info.signal, failed.signal]);
  let first: { cause: unknown } | undefined;
  const siblingErrors: string[] = [];
  const requests = Array.from({ length: slots }, async (_, slot) => {
    const lease: unknown = await provider.acquire({
      platform,
      runId,
      targetName,
      slot,
      slots,
      app: info.app.bundleId,
      appPath,
      projectRoot: info.projectRoot,
      env,
      signal: acquireSignal,
      log: (line) => info.log(`${provider.name} (${slot + 1} of ${slots}): ${line}`),
    });
    if (!isGrantedLease(lease)) throw new Error('returned a lease without an id');
    held.push(lease);
    return lease;
  });
  const settled = await Promise.allSettled(requests.map((request, slot) => request.catch((cause: unknown) => {
    if (first === undefined) {
      first = { cause };
      failed.abort();
    } else if (!acquireCancelled(cause, acquireSignal.reason)) {
      const detail = `slot ${slot + 1}: ${message(cause)}`;
      siblingErrors.push(detail);
      log(detail);
    }
    throw cause;
  })));
  const release = ({ signal, timeoutMs }: EngineDisposeOptions): Promise<void> => releaseAll(provider, held.splice(0), { runId, targetName, env, signal, timeoutMs, log });
  if (first !== undefined) throw await rollback(acquireFailure(provider, first.cause, siblingErrors), release, info.log);
  const leases = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));

  try {
    const bindings = leases.map((lease) => leaseBinding(provider, lease, platform, appPath, log));
    const siblings = new AbortController();
    const signal = AbortSignal.any([info.signal, siblings.signal]);
    let failure: { cause: unknown } | undefined;
    const prepared = await Promise.all(bindings.map(async (binding, slot) => {
      if (signal.aborted) return binding;
      try {
        info.log(`preparing ${deviceLabel(binding) ?? `lease ${binding.leaseId ?? ''}`} (${slot + 1} of ${slots})`);
        return await warmLease(runtime, binding, appPath, { ...info, signal });
      } catch (cause) {
        if (!signal.aborted) {
          failure = { cause };
          siblings.abort();
        }
        return binding;
      }
    }));
    if (failure !== undefined) throw failure.cause;
    if (info.signal.aborted) throw isE2EError(info.signal.reason) ? info.signal.reason : callAborted(info.signal, 'device preparation');
    const resources = prepared.map((binding, slot) => ({ binding, session: runtime.pool.sessionFor(runId, slot, targetName), runId, targetName }));
    return { resources, dispose: release };
  } catch (cause) {
    throw await rollback(cause, release, info.log);
  }
}

async function warmLease({ pool }: MobileRuntime, binding: SlotBinding, appPath: string | undefined, info: PoolPrepareInfo): Promise<SlotBinding> {
  return withDevice(pool.access, binding, info.signal, async (driver, call) => {
    if (appPath === undefined || binding.installedApp !== undefined) return binding;
    const named = info.app.bundleId;
    const pinned = named?.includes('.') === true ? named : undefined;
    const label = `install ${appPath}`;
    const { bundleId } = await runCommand(label, async () => answered(await driver.installApp(obj({ path: appPath, bundleId: pinned, reinstall: false }), call)), info.signal, deviceLabel(binding));
    if (pinned !== undefined && bundleId !== pinned) {
      throw new ConfigurationError('INVALID_CONFIG', `app.appPath ${appPath} installed ${bundleId}, but app.bundleId is ${pinned}`);
    }
    return { ...binding, installedApp: bundleId };
  });
}

const ROLLBACK_TIMEOUT_MS = 30_000;

async function rollback(cause: unknown, cleanup: (options: EngineDisposeOptions) => Promise<void>, log: (line: string) => void): Promise<unknown> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), ROLLBACK_TIMEOUT_MS);
  try {
    await cleanup({ signal: deadline.signal, timeoutMs: ROLLBACK_TIMEOUT_MS });
    return cause;
  } catch (failure) {
    deadline.abort();
    const detail = message(failure);
    log(`cleanup after failed prepare: ${detail}`);
    return withDetail(cause, detail);
  } finally {
    clearTimeout(timer);
  }
}

function withDetail(cause: unknown, detail: string): Error {
  if (isE2EError(cause) && cause.category === 'configuration') return new ConfigurationError(cause.code, `${cause.message}\n${detail}`, { cause });
  if (cause instanceof EngineError) return new EngineError(cause.code, `${cause.message}\n${detail}`, { retryable: cause.retryable, cause });
  return new EngineError('ENGINE_FAILURE', `${message(cause)}\n${detail}`, { retryable: false, cause });
}

function acquireCancelled(cause: unknown, reason: unknown): boolean {
  return cause === reason || (cause instanceof Error && cause.name === 'AbortError' && cause.cause === reason);
}

function acquireFailure(provider: DeviceProvider, cause: unknown, siblingErrors: readonly string[]): Error {
  const text = [`device provider "${provider.name}" could not lease a device: ${message(cause)}`, ...siblingErrors].join('\n');
  if (cause instanceof EngineError) return new EngineError(cause.code, text, { retryable: cause.retryable, cause });
  if (isE2EError(cause) && cause.category === 'configuration') return new ConfigurationError(cause.code, text, { cause });
  return new EngineError('ENGINE_FAILURE', text, { retryable: false, cause });
}

async function releaseAll(provider: DeviceProvider, leases: readonly DeviceLease[], context: DeviceReleaseContext): Promise<void> {
  if (leases.length === 0) return;
  const pending = new Map(leases.map((lease, index) => [index, lease]));
  const rejected: { readonly lease: DeviceLease; readonly cause: unknown }[] = [];
  const releases = Promise.all(
    leases.map(async (lease, index) => {
      try {
        await provider.release(lease, context);
      } catch (cause) {
        rejected.push({ lease, cause });
      } finally {
        pending.delete(index);
      }
    }),
  );
  await raceAbort(releases, context.signal, `releasing devices of "${provider.name}"`).catch(() => undefined);
  if (pending.size === 0 && rejected.length === 0) {
    context.log(`released ${leases.length} device(s)`);
    return;
  }
  const within = context.timeoutMs === undefined ? 'before cleanup was cancelled' : `within ${String(context.timeoutMs)}ms`;
  const details = [
    ...rejected.map(({ lease, cause }) => `could not release device ${lease.id}: ${leaseFailure(lease, cause).text}`),
    ...(pending.size === 0 ? [] : [`did not release ${[...pending.values()].map((lease) => `device ${lease.id}`).join(', ')} ${within}`]),
  ];
  const text = `device provider "${provider.name}" ${details.join('; ')}`;
  const first = rejected[0] === undefined ? undefined : leaseFailure(rejected[0].lease, rejected[0].cause).cause;
  if (pending.size === 0 && isE2EError(first) && rejected.every(({ cause }) => isE2EError(cause) && cause.category === 'configuration')) throw new ConfigurationError(first.code, text, { cause: first });
  throw new EngineError('ENGINE_FAILURE', text, { retryable: false, ...(first === undefined ? {} : { cause: first }) });
}

function leaseBinding(provider: DeviceProvider, lease: DeviceLease, platform: MobilePlatform, appPath: string | undefined, log: (line: string) => void): SlotBinding {
  const refused = (problem: string) => new EngineError('ENGINE_FAILURE', `device provider "${provider.name}" could not lease a device: ${problem}`, { retryable: false });
  const { id: leaseId, transport, device, deviceId, installedApp, metadata } = lease;
  let binding: SlotBinding;
  try {
    binding = slotBinding({ leaseId, transport, device, deviceId, installedApp, metadata }, platform);
  } catch (cause) {
    if (cause instanceof RejectedField) throw refused(`returned a lease the engine cannot use: ${cause.message}`);
    throw cause;
  }
  if (binding.transport?.kind === 'custom' && provider.connect === undefined) throw refused('returned a custom transport, but has no connect() to open it');
  if (binding.installedApp !== undefined && appPath === undefined) throw refused('reported an installed app for a request without `appPath`');
  if (binding.installedApp !== undefined && isLink(binding.installedApp)) throw refused('reported an installed app that is a link, not a bundle id or package');
  log(`leased ${leaseId}${binding.device === undefined ? '' : ` (${binding.device})`}`);
  return binding;
}

function isGrantedLease(value: unknown): value is DeviceLease {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string' && (value as { id: string }).id !== '';
}
