/**
 * The engine's `storage` group: a handle's cookies and origin storage as
 * Playwright's storage state, in a versioned JSON envelope. A set replaces
 * the handle's context with one seeded from it.
 */

import { ConfigurationError, type EngineStorage } from '@e2e-dev/core/engine';
import type { StorageState } from './attempt-session.ts';
import type { PlaywrightSurface } from './surface.ts';

const STATE_FORMAT = 'playwright-storage-state';

export function storageOf(surface: PlaywrightSurface): EngineStorage {
  return {
    get: (call) => surface.guard(call, 'storage read', async () => {
      const state = await surface.requireContext().storageState({ indexedDB: true });
      return { data: new Blob([JSON.stringify({ format: STATE_FORMAT, version: 1, state })], { type: 'application/json' }) };
    }),
    set: async (storage, call) => {
      // Read before the guard, whose translation would make a malformed blob a closed app.
      const state = storageStateOf(await storage.data.text());
      await surface.guard(call, 'storage write', (currentOperation) => surface.requireSession().replace(state, currentOperation));
    },
  };
}

/** The storage state inside a `storage.get` envelope; anything else is `SESSION_INVALID`. */
function storageStateOf(data: string): StorageState {
  let envelope: unknown;
  try {
    envelope = JSON.parse(data);
  } catch {
    throw new ConfigurationError('SESSION_INVALID', 'the stored browser storage is not JSON');
  }
  const { format, version, state } = (typeof envelope === 'object' && envelope !== null ? envelope : {}) as { format?: unknown; version?: unknown; state?: unknown };
  if (format !== STATE_FORMAT || version !== 1) {
    throw new ConfigurationError('SESSION_INVALID', `unsupported storage format ${String(format)}@${String(version)}`);
  }
  // A string here would be read by Playwright as a file path; stored storage must never point the browser at the filesystem.
  if (!isStorageState(state)) throw new ConfigurationError('SESSION_INVALID', 'the stored storage is not a storage-state object');
  return state;
}

/** True for the storage-state object shape; a string (a file path) or anything else is refused. */
function isStorageState(data: unknown): data is StorageState {
  return (
    typeof data === 'object' &&
    data !== null &&
    Array.isArray((data as { cookies?: unknown }).cookies) &&
    Array.isArray((data as { origins?: unknown }).origins)
  );
}
