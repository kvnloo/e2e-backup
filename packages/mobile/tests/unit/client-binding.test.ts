import { afterEach, expect, it, vi } from 'vitest';
import { mobile } from '../../src/engine.ts';
import { obj } from '@e2e-dev/core/engine';
import type { SlotBinding } from '../../src/bindings.ts';
import { createFakeClient } from '../helpers/fake-client.ts';

const created = vi.hoisted(() => vi.fn());
vi.mock('agent-device', async (original) => ({
  ...await original<typeof import('agent-device')>(),
  createAgentDeviceClient: (config: unknown) => { created(config); return createFakeClient().client; },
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
    app: { declared: obj({ bundleId: 'com.example.app' }) },
    projectRoot: '/project',
    worker: { binding: { ...binding, session: 'e2e-lease-lease-1' }, session: 'e2e-lease-lease-1', runId: 'run', targetName: 'ios' },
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

it('connects an externally managed session\'s client to a running daemon only, even when a lease asks for a managed one', async () => {
  for (const client of [undefined, { daemonLifecycle: 'managed' as const }]) {
    created.mockClear();
    const engine = mobile({ platform: 'ios', session: 'qa-session', externallyManaged: true });
    const binding: SlotBinding = client === undefined ? {} : { client };
    const starting = engine.start({
      app: { declared: obj({ bundleId: 'com.example.app' }) },
      projectRoot: '/project',
      worker: { binding: { ...binding, session: 'qa-session' }, session: 'qa-session', runId: 'run', targetName: 'ios' },
      headed: false,
      onEvent() {},
      signal: new AbortController().signal,
    });
    // The scripted daemon lists no session, so the start fails after its client was made.
    await expect(starting).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/no agent-device session "qa-session" is open/) });
    expect(created).toHaveBeenLastCalledWith(expect.objectContaining({ session: 'qa-session', daemonLifecycle: 'attach' }));
  }
});
