/** When the engine starts this machine's agent-device daemon, and that an interrupt during the start settles at once. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEngine, mobileRuntime } from '../../src/engine.ts';
import { createFakeClient } from '../helpers/fake-client.ts';
import { PROJECT_ROOT } from '../helpers/harness.ts';

const app = { declared: { bundleId: 'Settings' } };
const common = { app, projectRoot: PROJECT_ROOT, headed: false, onEvent: () => undefined };

function engine(startDaemon: () => Promise<void>) {
  return buildEngine(mobileRuntime({ platform: 'ios' }, () => createFakeClient().client, startDaemon));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('agent-device daemon start', () => {
  it('starts no daemon for a target with no workers', async () => {
    const startDaemon = vi.fn(async () => undefined);
    const prepared = await engine(startDaemon).prepare!({ ...common, runId: 'run-1', targetName: 'ios', maxWorkers: 0, signal: new AbortController().signal });
    expect(prepared.workers ?? []).toEqual([]);
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it('starts no local daemon when starting a provider-backed worker without prepared data', async () => {
    const startDaemon = vi.fn(async () => undefined);
    const provider = { name: 'toy-cloud', acquire: vi.fn(), release: vi.fn() };
    const handle = buildEngine(mobileRuntime({ platform: 'ios', device: provider }, () => createFakeClient().client, startDaemon));
    await expect(handle.start({ ...common, signal: new AbortController().signal })).rejects.toThrow(/provider|prepare/i);
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it('starts no daemon for an externally managed session, whose daemon is its owner\'s', async () => {
    // A device the shell names (`e2e run --device`) would be checked against the listed session's.
    vi.stubEnv('E2E_DEVICE', undefined);
    const startDaemon = vi.fn(async () => undefined);
    const listed = [{ name: 'qa-session', device: { platform: 'ios', id: 'U-ATT', name: 'iPhone 17' } }];
    const handle = buildEngine(mobileRuntime({ platform: 'ios', session: 'qa-session', externallyManaged: true }, () => createFakeClient({ 'sessions.list': () => listed }).client, startDaemon));
    const signal = new AbortController().signal;
    const prepared = await handle.prepare!({ ...common, runId: 'run-1', targetName: 'ios', maxWorkers: 1, signal });
    const worker = await handle.start({ ...common, worker: prepared.workers![0]!, signal });
    await worker.dispose({ signal, timeoutMs: 5_000 });
    await prepared.dispose!({ signal, timeoutMs: 5_000 });
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it.each(['prepare', 'doctor', 'start'] as const)('%s settles as cancelled when interrupted during the daemon start', async (step) => {
    const startDaemon = vi.fn(() => new Promise<void>(() => undefined));
    const handle = engine(startDaemon);
    const controller = new AbortController();
    const { signal } = controller;
    const pending =
      step === 'prepare' ? handle.prepare!({ ...common, runId: 'run-1', targetName: 'ios', maxWorkers: 1, signal })
      : step === 'doctor' ? handle.doctor!({ ...common, signal })
      : handle.start({ ...common, signal });
    await vi.waitFor(() => expect(startDaemon).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
