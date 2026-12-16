import { randomUUID } from 'node:crypto';
import type { ElementHandle } from 'playwright-core';

const KEY = 'e2e.observed.scope';

/** Mark only the verified frame elements and the document of the original observation handle. */
export async function markObserved(handle: ElementHandle, kind: 'element' | 'document'): Promise<string> {
  const stamp = randomUUID();
  await handle.evaluate((element, options) => {
    const subject = options.kind === 'document' ? element.ownerDocument : element;
    Object.defineProperty(subject, Symbol.for(options.key), { value: options.stamp, configurable: true });
  }, { kind, stamp, key: KEY });
  return stamp;
}

/** Runs before Playwright enters a frame or searches its document, in the same selector evaluation. */
export const OBSERVED_SELECTOR_ENGINE = {
  name: 'e2e-observed',
  source: `() => {
    const key = Symbol.for(${JSON.stringify(KEY)});
    const queryAll = (root, stamp) => root[key] === stamp ? [root] : [];
    return { queryAll, query: (root, stamp) => queryAll(root, stamp)[0] ?? null };
  }`,
};

/** The selector step that admits the exact object marked for this probe. */
export function observedSelector(stamp: string): string {
  return `${OBSERVED_SELECTOR_ENGINE.name}=${stamp}`;
}
