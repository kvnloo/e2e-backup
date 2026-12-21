import { afterEach, expect, it, vi } from 'vitest';
import { mobile } from '../../src/engine.ts';
import type { SlotBinding } from '../../src/bindings.ts';
import { createFakeClient } from '../helpers/fake-client.ts';

const { created, ensured } = vi.hoisted(() => ({ created: vi.fn(), ensured: vi.fn(async () => {}) }));
vi.mock('agent-device', async (original) => ({
  ...await original<typeof import('agent-device')>(),
  ensureDaemon: ensured,
  createAgentDeviceClient: (config: unknown) => { created(config); return createFakeClient({ 'devices.list': () => [] }).client; },
}));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each([false, true])('keeps an explicit provider binding when ambient daemon settings exist, remote=%s', async (remote) => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'http://127.0.0.1:1');
  vi.stubEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', 'unrelated-token');
  vi.stubEnv('AGENT_DEVICE_DAEMON_TRANSPORT', 'http');
  const binding: SlotBinding = {
    client: { stateDir: '/leased-daemon', leaseId: 'lease-1' },
    ...(remote ? { daemon: { baseUrl: 'https://leased.example', authToken: 'lease-token' } } : {}),
  };
  const engine = mobile({ platform: 'ios', device: 'leased-device' });
  const worker = await engine.start!({
    app: { declared: { bundleId: 'com.example.app' } },
    projectRoot: '/project',
    resource: { binding: { ...binding, session: 'e2e-lease-lease-1' }, session: 'e2e-lease-lease-1', runId: 'run', targetName: 'ios' },
    headed: false,
    onEvent() {},
    signal: new AbortController().signal,
  });
  await worker.dispose({ signal: new AbortController().signal });
  expect(created).toHaveBeenCalledWith({
    stateDir: '/leased-daemon', leaseId: 'lease-1', session: 'e2e-lease-lease-1',
    daemonBaseUrl: remote ? 'https://leased.example' : '',
    daemonAuthToken: remote ? 'lease-token' : '',
    ...(remote ? {} : { daemonTransport: 'auto' }),
  });
  expect(process.env.AGENT_DEVICE_DAEMON_BASE_URL).toBe('http://127.0.0.1:1');
});

it('omits storage on opened handles when AGENT_DEVICE_DAEMON_BASE_URL points at a remote daemon', async () => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'https://ambient.example');
  const engine = mobile({ platform: 'android', device: 'R5CT1234ABC' });
  const worker = await engine.start!({
    app: { declared: { bundleId: 'com.example.app' } },
    projectRoot: '/project',
    resource: { binding: { device: 'R5CT1234ABC' }, session: 'e2e-android-0', runId: 'run', targetName: 'android' },
    headed: false,
    onEvent() {},
    signal: new AbortController().signal,
  });
  try {
    const handle = await worker.launch({ signal: new AbortController().signal });
    expect(handle.storage).toBeUndefined();
    await handle.dispose({ signal: new AbortController().signal });
  } finally {
    await worker.dispose({ signal: new AbortController().signal });
  }
});

it('resolves HarmonyOS inventory on this host when an ambient remote daemon is configured', async () => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'https://remote.example');
  const engine = mobile({ platform: 'harmonyos' });
  await expect(engine.provision!({
    runId: 'run', targetName: 'phone', projectRoot: '/project', app: { declared: { bundleId: 'counter' } },
    demand: 1, headed: false, signal: new AbortController().signal, onEvent() {},
  })).rejects.toThrow(/No connected HarmonyOS phone/);
  expect(ensured).toHaveBeenCalledTimes(1);
  expect(ensured.mock.invocationCallOrder[0]!).toBeLessThan(created.mock.invocationCallOrder[0]!);
  expect(created).toHaveBeenCalledWith(expect.objectContaining({ daemonBaseUrl: '', daemonAuthToken: '', daemonTransport: 'auto' }));
});
