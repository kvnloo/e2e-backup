import type { ElementHandle, Frame, Locator } from 'playwright-core';
import { EngineError, TestError, type LocatorExpression } from '@e2e-dev/core/engine';
import { isOnSiteFrame } from './observation.ts';
import type { TabTarget } from './tab-target.ts';

/** Each selector must uniquely reach the actual ancestor before we enter it. */
export async function withObservedFrame<T>(
  tab: TabTarget,
  site: string | undefined,
  id: string,
  selectors: readonly string[],
  read: (target: ElementHandle<Element>, frames: ElementHandle<Element>[]) => Promise<T>,
): Promise<T | undefined> {
  const target = await tab.refs.observedElement(id);
  const owner = await target.ownerFrame().catch(() => null);
  const ancestors: Frame[] = [];
  for (let at = owner; at !== null && at.parentFrame() !== null; at = at.parentFrame()) ancestors.unshift(at);
  if (selectors.length === 0 || ancestors.length !== selectors.length) return undefined;
  const frames: ElementHandle<Element>[] = [];
  try {
    let frame = tab.page.mainFrame();
    for (const [index, selector] of selectors.entries()) {
      const matches = await frame.locator(selector).elementHandles() as ElementHandle<Element>[];
      frames.push(...matches);
      if (matches.length !== 1) return undefined;
      const child = await matches[0]!.contentFrame();
      if (child === null || child !== ancestors[index] || !isOnSiteFrame(child.url(), site)) return undefined;
      frame = child;
    }
    return await read(target, frames);
  } finally {
    for (const frame of frames) void frame.dispose().catch(() => undefined);
  }
}

/** Unpack the node id and outermost-first selectors supplied by frameScope. */
export function frameProbe(expression: LocatorExpression) {
  if (expression.kind !== 'custom' || expression.type !== 'observedDocument') return undefined;
  const { value, source } = expression;
  if (
    !Array.isArray(value) || value.length < 2 || !value.every((part) => typeof part === 'string' && part !== '') ||
    expression.scope !== undefined || source === undefined || !probeQuery(source)
  ) {
    throw new TestError('INVALID_LOCATOR', 'an observed document needs a node id, a frame path and a semantic query');
  }
  return { id: value[0]!, selectors: value.slice(1), source };
}

/** Recorder queries can narrow by a container or its text, but never enter another frame. */
function probeQuery(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'query': return expression.scope === undefined || probeQuery(expression.scope);
    case 'filter': return expression.has === undefined && expression.hasNot === undefined && probeQuery(expression.source);
    default: return false;
  }
}

/**
 * A Frame survives navigation. A Document handle taken through the original
 * observation cannot move to its replacement, even during selector evaluation.
 * Playwright's handle API only accepts strings, so use the pinned version's
 * compiled selector or decline the probe if that representation changes.
 */
export async function probeMatches(target: ElementHandle<Element>, locator: Locator): Promise<ElementHandle<Element>[]> {
  const selector: unknown = Reflect.get(locator, '_selector');
  if (typeof selector !== 'string' || selector === '') {
    throw new EngineError('UNSUPPORTED_CAPABILITY', 'Playwright did not expose the compiled locator selector', { retryable: false });
  }
  const documentHandle = await target.evaluateHandle(() => document);
  try {
    const root = documentHandle.asElement();
    if (root === null) return [];
    return await root.$$(selector) as ElementHandle<Element>[];
  } finally {
    void documentHandle.dispose().catch(() => undefined);
  }
}
