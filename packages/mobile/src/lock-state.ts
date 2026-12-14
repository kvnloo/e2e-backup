/** Reads the device's lock state through agent-device's `lock-screen status`. */

import { isAgentDeviceError, normalizeAgentDeviceError } from 'agent-device';
import { EngineError } from '@e2e-dev/core/engine';
import type { DeviceSelection } from './bindings.ts';
import { isNoSession, message } from './errors.ts';
import type { AgentDeviceClient } from './options.ts';

/**
 * Reads whether the device's screen is locked without changing anything on it.
 *
 * The engine always sends `action: 'status'`, so an `INVALID_ARGS` refusal that
 * is not a missing-session error means a daemon older than agent-device 0.21.47
 * (which only accepted `lock` and `unlock`), not bad user input: it becomes
 * `UNSUPPORTED_CAPABILITY`. Any missing or unrecognized `state` is
 * `ENGINE_FAILURE`.
 */
export async function readLocked(client: AgentDeviceClient, selection: DeviceSelection): Promise<boolean> {
  let result: Awaited<ReturnType<AgentDeviceClient['command']['lockScreen']>>;
  try {
    result = await client.command.lockScreen({ ...selection, action: 'status' });
  } catch (cause) {
    if (!isNoSession(cause) && isAgentDeviceError(cause) && normalizeAgentDeviceError(cause).code === 'INVALID_ARGS') {
      throw new EngineError('UNSUPPORTED_CAPABILITY', `context.isLocked failed: ${message(cause)}`, {
        retryable: false,
        cause,
      });
    }
    throw cause;
  }
  const state = typeof result === 'object' && result !== null ? (result as { readonly state?: unknown }).state : undefined;
  if (state === 'locked') return true;
  if (state === 'unlocked') return false;
  throw new EngineError(
    'ENGINE_FAILURE',
    state === undefined
      ? 'context.isLocked failed: agent-device reported no lock state'
      : `context.isLocked failed: agent-device reported unexpected lock state ${JSON.stringify(state)}`,
    { retryable: false },
  );
}
