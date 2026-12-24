import { EngineError, type EngineCall } from '@e2e-dev/core/engine';
import { cancelled, isUnreadableScreen } from './errors.ts';
import type { ProjectedNode } from './nodes.ts';
import { findTapped, standsAlone, type NodeBinding, type Screen } from './screen.ts';
import { notActionable, sleep, type InputBudget } from './support.ts';
import type { SurfaceHost } from './surface-rest.ts';

const CHECKED_POLL_MS = 100;
const CHECKED_MARGIN_MS = 50;

export async function confirmChecked(
  readScreen: SurfaceHost['readScreen'],
  entry: NodeBinding,
  wanted: boolean,
  pressed: Screen | undefined,
  operation: EngineCall,
  budget: InputBudget,
): Promise<void> {
  const verb = wanted ? 'check' : 'uncheck';
  const unchanged = (detail = '', cause?: unknown): EngineError => {
    const error = notActionable(`${verb} tapped node ${entry.id} but its checked state did not change${detail}`);
    return cause === undefined ? error : new EngineError(error.code, error.message, { retryable: false, cause });
  };
  const unconfirmed = (cause?: unknown): EngineError =>
    new EngineError('ACTION_MAY_HAVE_COMMITTED', `${verb} tapped node ${entry.id} but no read after the tap showed its checked state; the tap may have changed it`, {
      retryable: false,
      cause,
    });
  const before = pressed?.index ?? [];
  if (!standsAlone(entry, before)) return;
  let seenUnchanged = false;
  for (;;) {
    let found: ProjectedNode | undefined;
    let truncated = false;
    let unreadable: unknown;
    try {
      const screen = await readScreen(operation, budget);
      truncated = !screen.read.complete;
      found = findTapped(entry, screen.index, before);
    } catch (cause) {
      if (operation.signal.aborted || (cause instanceof EngineError && cause.code === 'CANCELLED')) throw cause;
      if (!isUnreadableScreen(cause)) {
        if (!seenUnchanged) throw unconfirmed(cause);
        if (cause instanceof EngineError && (cause.code === 'ACTION_MAY_HAVE_COMMITTED' || cause.code === 'OPERATION_TIMEOUT')) {
          throw unchanged(' before the device answered the last read', cause);
        }
        throw cause;
      }
      unreadable = cause;
      truncated = true;
    }
    const remainingMs = budget.remainingMs();
    if (found === undefined && !truncated) return;
    const checked = found?.node.states?.checked;
    if (checked === wanted) return;
    if (checked !== undefined) seenUnchanged = true;
    if (remainingMs <= CHECKED_MARGIN_MS) throw seenUnchanged ? unchanged('', unreadable) : unconfirmed(unreadable);
    await sleep(Math.min(CHECKED_POLL_MS, remainingMs - CHECKED_MARGIN_MS), operation.signal);
    if (operation.signal.aborted) throw cancelled(`${verb} cancelled`);
  }
}
