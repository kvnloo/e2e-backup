import { describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import { PageLogTracker } from '../../src/app-log.ts';

/** A page that may yet join the tabs: the tracker only listens for its close. */
function page(): Page {
  return { once: () => undefined } as unknown as Page;
}

describe('PageLogTracker', () => {
  it('keeps every uncaught error a held page throws when its console messages pass the limit', () => {
    const tracker = new PageLogTracker();
    const held = page();
    tracker.hold(held);
    const delivered: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      tracker.withScreen(held, () => { delivered.push(`error ${index}`); }, true);
    }
    for (let index = 0; index < 700; index += 1) {
      tracker.withScreen(held, () => { delivered.push(`message ${index}`); }, false);
    }

    tracker.assign(held, { id: 'screen-2', first: false });

    expect(delivered.filter((each) => each.startsWith('error'))).toHaveLength(10);
    expect(delivered.filter((each) => each.startsWith('message'))).toHaveLength(500);
    expect(delivered.find((each) => each.startsWith('message'))).toBe('message 200');
  });

  it('keeps the first uncaught errors a held page throws when its errors pass the limit', () => {
    const tracker = new PageLogTracker();
    const held = page();
    tracker.hold(held);
    const delivered: number[] = [];
    for (let index = 0; index < 600; index += 1) {
      tracker.withScreen(held, () => { delivered.push(index); }, true);
    }

    tracker.release(held);

    expect(delivered).toHaveLength(500);
    expect(delivered.slice(0, 4)).toEqual([0, 1, 2, 103]);
    expect(delivered.at(-1)).toBe(599);
  });
});
