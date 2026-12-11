import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';

/**
 * What the built-in fixtures read off a session while they are built, as a
 * session with no capability answers it: nothing more is read until a
 * fixture that needs the engine is.
 */
const BUILT_WITHOUT_ENGINE: Readonly<Record<string, unknown>> = {
  verbs: new Set(),
  tapModifiers: false,
  windows: { addressable: false },
};

/**
 * The session of an attempt whose code destructures no fixture that needs the
 * engine (`FixturePlan.launches`): no worker starts and no handle opens for
 * it. Anything beyond what the fixtures read as they are built is a runner
 * bug, and throws instead of opening one.
 */
export function unlaunchedSession(targetName: string): TargetSession {
  return new Proxy({} as TargetSession, {
    get(_target, key) {
      if (typeof key === 'string' && Object.hasOwn(BUILT_WITHOUT_ENGINE, key)) return BUILT_WITHOUT_ENGINE[key];
      throw new Error(`target "${targetName}" launched no app for this attempt, yet the runner read "${key.toString()}" off its session: its code destructures no fixture that needs one`);
    },
  });
}
