import { afterEach, expect, it, vi } from 'vitest';
import { mobile } from '../../src/engine.ts';
import type { SlotBinding } from '../../src/bindings.ts';
import { createFakeClient } from '../helpers/fake-client.ts';

const { created, ensured } = vi.hoisted(() => ({ created: vi.fn(), ensured: vi.fn(async () => {}) }));
vi.mock('agent-device', async (original) => ({
  ...await original<typeof import('agent-device')>(),
  ensureDaemon: ensured,
  createAgentDeviceClient: (config: unknown, deps: unknown) => { created(config, deps); return createFakeClient({ 'devices.list': () => [] }).client; },
}));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each([false, true])('keeps an explicit provider binding when ambient daemon settings exist, remote=%s', async (remote) => {
  const localEnv = { ...process.env };
  for (const key of ['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN', 'AGENT_DEVICE_DAEMON_TRANSPORT', 'AGENT_DEVICE_DAEMON_SERVER_MODE']) delete localEnv[key];
  vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'http://127.0.0.1:1');
  vi.stubEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', 'unrelated-token');
  vi.stubEnv('AGENT_DEVICE_DAEMON_TRANSPORT', 'http');
  vi.stubEnv('AGENT_DEVICE_DAEMON_SERVER_MODE', 'http');
  const binding: SlotBinding = {
    client: { stateDir: '/leased-daemon', leaseId: 'lease-1' },
    ...(remote ? { daemon: { baseUrl: 'https://leased.example', authToken: 'lease-token' } } : {}),
  };
  const engine = mobile({ app: { bundleId: 'com.example.app' }, platform: 'ios', device: 'leased-device' });
  const worker = await engine.start!({
    projectRoot: '/project',
    resource: { binding: { ...binding, session: 'e2e-lease-lease-1' }, session: 'e2e-lease-lease-1', runId: 'run', targetName: 'ios' },
    headed: false,
    onEvent() {},
    signal: new AbortController().signal,
  });
  await worker.dispose({ signal: new AbortController().signal });
  expect(created).toHaveBeenCalledWith({
    stateDir: '/leased-daemon', leaseId: 'lease-1', session: 'e2e-lease-lease-1',
    ...(remote ? { daemonBaseUrl: 'https://leased.example', daemonAuthToken: 'lease-token' } : {}),
  }, remote ? {} : { host: { env: localEnv, cwd: process.cwd() } });
  expect(process.env.AGENT_DEVICE_DAEMON_BASE_URL).toBe('http://127.0.0.1:1');
});

it('omits storage on opened handles when AGENT_DEVICE_DAEMON_BASE_URL points at a remote daemon', async () => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'https://ambient.example');
  const engine = mobile({ platform: 'android', device: 'R5CT1234ABC', app: { bundleId: 'com.example.app' } });
  const worker = await engine.start!({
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
  const engine = mobile({ app: { bundleId: 'counter' }, platform: 'harmonyos' });
  await expect(engine.provision!({
    runId: 'run', targetName: 'phone', projectRoot: '/project',
    demand: 1, headed: false, signal: new AbortController().signal, onEvent() {},
  })).rejects.toThrow(/No connected HarmonyOS phone/);
  expect(ensured).toHaveBeenCalledTimes(1);
  expect(ensured.mock.invocationCallOrder[0]!).toBeLessThan(created.mock.invocationCallOrder[0]!);
  expect(created).toHaveBeenCalledWith({ session: expect.any(String) }, { host: { env: expect.not.objectContaining({ AGENT_DEVICE_DAEMON_BASE_URL: expect.anything() }), cwd: process.cwd() } });
});
