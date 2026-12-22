import { TestError } from '@e2e-dev/core/engine';
import type { AgentDeviceClient } from './options.ts';
import type { DeviceSelection } from './bindings.ts';

type TvRemoteButton = Parameters<AgentDeviceClient['command']['tvRemote']>[0]['button'];

/**
 * agent-device's button for each remote key. On an Apple TV, `back` and
 * `menu` press the same Siri Remote button, which goes back. `play` is the dedicated Play
 * button; the one that toggles, which most Android TV remotes carry, is
 * `play-pause`. agent-device serves `tv-remote` on Android TV, tvOS,
 * and Vega OS targets only, so any other device refuses every button. An Apple
 * TV refuses the media and channel buttons, and Vega OS the media buttons;
 * each reaches the test as `UNSUPPORTED_CAPABILITY`.
 */
const REMOTE_BUTTONS = {
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
  select: 'select',
  back: 'back',
  menu: 'menu',
  home: 'home',
  play: 'media-play',
  pause: 'media-pause',
  'play-pause': 'media-play-pause',
  stop: 'media-stop',
  rewind: 'media-rewind',
  'fast-forward': 'media-fast-forward',
  next: 'media-next',
  previous: 'media-previous',
  'channel-up': 'channel-up',
  'channel-down': 'channel-down',
} as const satisfies Record<string, TvRemoteButton>;

/** A TV remote key `context.pressRemote` takes. */
export type RemoteKey = keyof typeof REMOTE_BUTTONS;

export const REMOTE_KEYS = Object.keys(REMOTE_BUTTONS) as [RemoteKey, ...RemoteKey[]];

export function pressRemote(client: AgentDeviceClient, key: RemoteKey, selection: DeviceSelection): Promise<unknown> {
  return client.command.tvRemote({ ...selection, button: REMOTE_BUTTONS[key] });
}

export function requireRemoteKey(key: unknown): asserts key is RemoteKey {
  if (typeof key === 'string' && Object.hasOwn(REMOTE_BUTTONS, key)) return;
  throw new TestError('INVALID_ARGUMENT', `context.pressRemote(${JSON.stringify(key)}): not a remote key; press one of ${REMOTE_KEYS.join(', ')}`);
}
