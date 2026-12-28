import { TestError } from '@e2e-dev/core/engine';
import type { RemoteKey } from './wire.ts';

export const REMOTE_KEYS = Object.keys({
  up: true,
  down: true,
  left: true,
  right: true,
  select: true,
  back: true,
  menu: true,
  home: true,
  play: true,
  pause: true,
  'play-pause': true,
  stop: true,
  rewind: true,
  'fast-forward': true,
  next: true,
  previous: true,
} satisfies Record<RemoteKey, true>) as [RemoteKey, ...RemoteKey[]];

export function requireRemoteKey(key: unknown): asserts key is RemoteKey {
  if (typeof key === 'string' && (REMOTE_KEYS as readonly string[]).includes(key)) return;
  throw new TestError('INVALID_ARGUMENT', `context.pressRemote(${JSON.stringify(key)}): not a remote key; press one of ${REMOTE_KEYS.join(', ')}`);
}
