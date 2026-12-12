import type { StopDaemonOptions } from 'agent-device';

/** The environment and working directory agent-device launches a daemon with and resolves a client's settings from. */
export type AgentDeviceHost = NonNullable<StopDaemonOptions['host']>;

/** The settings through which a client reaches a remote daemon instead of the one on its `stateDir`. */
const REMOTE_DAEMON_SETTINGS = [
  'AGENT_DEVICE_DAEMON_BASE_URL',
  'AGENT_DEVICE_DAEMON_AUTH_TOKEN',
  'AGENT_DEVICE_DAEMON_TRANSPORT',
  'AGENT_DEVICE_DAEMON_SERVER_MODE',
] as const;

/**
 * `env` in this process's directory, without the settings that select a remote
 * daemon, so a client given it reaches only the daemon on its own `stateDir`.
 */
export function localHost(env: NodeJS.ProcessEnv = process.env): AgentDeviceHost {
  const local = { ...env };
  for (const key of REMOTE_DAEMON_SETTINGS) delete local[key];
  return { env: local, cwd: process.cwd() };
}
