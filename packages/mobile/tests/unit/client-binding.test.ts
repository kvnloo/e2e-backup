import { afterEach, expect, it, vi } from 'vitest';
import { mobile } from '../../src/engine.ts';
import type { SlotBinding } from '../../src/bindings.ts';
import { createFakeClient } from '../helpers/fake-client.ts';

const created = vi.hoisted(() => vi.fn());
vi.mock('agent-device', async (original) => ({
  ...await original<typeof import('agent-device')>(),
  createAgentDeviceClient: (config: unknown, deps: unknown) => { created(config, deps); return createFakeClient().client; },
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
  const worker = await engine.start({
    app: { declared: { bundleId: 'com.example.app' } },
    projectRoot: '/project',
    worker: { binding: { ...binding, session: 'e2e-lease-lease-1' }, session: 'e2e-lease-lease-1', runId: 'run', targetName: 'ios' },
    headed: false,
    onEvent() {},
    signal: new AbortController().signal,
  });
  await worker.dispose({ signal: new AbortController().signal });
  expect(created).toHaveBeenCalledWith({
    stateDir: '/leased-daemon', leaseId: 'lease-1', session: 'e2e-lease-lease-1',
    ...(remote ? { daemonBaseUrl: 'https://leased.example', daemonAuthToken: 'lease-token' } : {}),
  }, remote ? {} : { host: { env: expect.any(Object), cwd: process.cwd() } });
  if (!remote) {
    const { env } = (created.mock.calls[0]![1] as { host: { env: NodeJS.ProcessEnv } }).host;
    for (const key of ['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN', 'AGENT_DEVICE_DAEMON_TRANSPORT']) expect(env).not.toHaveProperty(key);
  }
  expect(process.env.AGENT_DEVICE_DAEMON_BASE_URL).toBe('http://127.0.0.1:1');
});
