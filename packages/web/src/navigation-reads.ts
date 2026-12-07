/**
 * Page code the page's own navigation can cut off. A read that changes
 * nothing is read again on the new document; work that may have changed
 * something lets the new document load and then throws its failure. Both
 * decide the same way whether the page replaced the document under them.
 */

import type { Frame, Page } from 'playwright-core';
import { Deadline, EngineError, type OperationContext } from '@e2e-dev/core/engine';
import { isClassified, isNavigationRace, isPwTimeout } from './support.ts';

/**
 * How long a failed read waits for the navigation event after Playwright has
 * already reported the document's context destroyed. The event is the commit
 * that destroyed the context, queued behind the read's rejection.
 */
const NAVIGATION_EVENT_GRACE_MS = 250;

/**
 * Runs page code that may send the page to another document. When it fails
 * because the page replaced its document under it, the new document is left
 * to load before the failure is thrown, so the step after it does not race
 * that navigation. The failure itself is thrown unchanged.
 */
export async function throughNavigation<T>(page: Page, operation: OperationContext, work: () => Promise<T>): Promise<T> {
  const deadline = new Deadline(operation.timeoutMs);
  const documents = watchDocuments(page);
  try {
    return await work();
  } catch (cause) {
    if (await documents.replacedUnder(cause, operation, deadline)) await untilLoaded(page, deadline);
    throw cause;
  } finally {
    documents.stop();
  }
}

/**
 * Runs a read that changes nothing, and reads again when the page replaced
 * the document it read: a page can leave its document from a timer or a
 * tool that answered first, and the read would otherwise fail on the
 * document being torn down. Each read runs on the page `currentPage` returns
 * when it starts. With `waitForMainFrameLoad`, only a new document in the
 * main frame counts, and it loads before the next read, within the
 * operation's deadline: a frame inside the page detaches before the main
 * frame commits, while the old document still reports itself loaded. A read
 * that ends before the navigation commits reads the old document. A
 * classified failure is the page's answer and is thrown unchanged.
 */
export async function readThroughNavigation<T>(
  currentPage: () => Page,
  operation: OperationContext,
  label: string,
  read: (page: Page, deadline: Deadline) => Promise<T>,
  options: { readonly waitForMainFrameLoad?: boolean } = {},
): Promise<T> {
  const deadline = new Deadline(operation.timeoutMs);
  const frames = options.waitForMainFrameLoad === true ? 'main' : 'every';
  for (;;) {
    const page = currentPage();
    const documents = watchDocuments(page, frames);
    try {
      return await read(page, deadline);
    } catch (cause) {
      if (!(await documents.replacedUnder(cause, operation, deadline))) throw cause;
      if (options.waitForMainFrameLoad === true) await untilLoaded(page, deadline);
      if (operation.signal.aborted) throw cause;
      if (deadline.expired()) {
        throw new EngineError('OPERATION_TIMEOUT', `${label} timed out after ${operation.timeoutMs}ms while the page replaced its document`, { retryable: false, cause });
      }
    } finally {
      documents.stop();
    }
  }
}

/** Lets the page's new document load within `deadline`. One still loading then is left to the next read or step. */
async function untilLoaded(page: Page, deadline: Deadline): Promise<void> {
  await page.waitForLoadState('load', { timeout: Math.max(1, deadline.remaining()) }).catch(() => undefined);
}

/**
 * Watches `page` until `stop` for a frame that commits a new document or
 * detaches, either of which replaces a document a read is using. With
 * `frames: 'main'`, only the main frame's commit counts, for a read of the
 * main frame's document alone.
 */
function watchDocuments(page: Page, frames: 'main' | 'every' = 'every'): {
  /**
   * Whether `cause` came from the page replacing its document: a frame
   * committed a new document or detached while watched. The commit's event
   * can arrive after the rejection, so a failure that reads like a navigation
   * race waits a short grace for it. A classified failure is the page's
   * answer, and a timeout, or a failure of an aborted operation, never
   * counts.
   */
  readonly replacedUnder: (cause: unknown, operation: OperationContext, deadline: Deadline) => Promise<boolean>;
  readonly stop: () => void;
} {
  let replaced = false;
  let notify: (() => void) | undefined;
  const mark = (frame: Frame): void => {
    if (frames === 'main' && frame !== page.mainFrame()) return;
    replaced = true;
    notify?.();
  };
  /** Resolves when a document has been replaced, or after `timeoutMs` if none was. */
  const whenReplaced = (timeoutMs: number): Promise<void> => {
    if (replaced || timeoutMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      notify = done;
      function done(): void {
        clearTimeout(timer);
        notify = undefined;
        resolve();
      }
    });
  };
  page.on('framenavigated', mark);
  page.on('framedetached', mark);
  return {
    replacedUnder: async (cause, operation, deadline) => {
      if (isClassified(cause) || isPwTimeout(cause) || operation.signal.aborted) return false;
      if (!replaced && isNavigationRace(cause)) await whenReplaced(Math.min(NAVIGATION_EVENT_GRACE_MS, deadline.remaining()));
      return replaced;
    },
    stop: () => {
      page.off('framenavigated', mark);
      page.off('framedetached', mark);
    },
  };
}
