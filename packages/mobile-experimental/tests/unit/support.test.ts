import { describe, expect, it, vi } from 'vitest';
import type { DriverErrorCode, Envelope } from '../../src/wire.ts';
import { centringDrags, InputBudget, screenLocation, swipeDrags } from '../../src/support.ts';

const ok = <T>(value: T): Envelope<T> => ({ ok: true, value });
const refusal = (code: DriverErrorCode, delivered: boolean): Envelope<never> => ({ ok: false, error: { code, message: 'covered', delivered, retryable: false } });

describe('support helpers', () => {
  it('sends an input with what is left of its budget, and reports one cut off as possibly committed', async () => {
    const hung = () => new Promise<never>(() => undefined);
    vi.useFakeTimers();
    try {
      const cut = new InputBudget('tap', 300, (pending) => pending, new AbortController().signal).send(hung);
      const committed = expect(cut).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await vi.advanceTimersByTimeAsync(300);
      await committed;

      // oxlint-disable-next-line e2e/no-test-sleep -- advanced by fake timers
      const late = new InputBudget('tap', 10, (pending) => pending, new AbortController().signal).send(() => new Promise<Envelope<string>>((resolve) => setTimeout(() => resolve(ok('tapped')), 200)));
      await vi.advanceTimersByTimeAsync(200);
      await expect(late).resolves.toBe('tapped');

      const spent = new InputBudget('tap', 100, (pending) => pending, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(100);
      let dispatched = false;
      await expect(spent.send(async () => ok((dispatched = true)))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'tap timed out before it was sent' });
      expect(dispatched).toBe(false);
      const twoStep = new InputBudget('press', 100, (pending) => pending, new AbortController().signal);
      await twoStep.send(async () => ok(null));
      await vi.advanceTimersByTimeAsync(100);
      await expect(twoStep.send(async () => ok(null))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });

      const covered = (delivered: boolean) => async () => refusal('ELEMENT_NOT_ACTIONABLE', delivered);
      const unsent = new InputBudget('press', 100, (pending) => pending, new AbortController().signal);
      await expect(unsent.send(covered(false))).rejects.toMatchObject({ failure: { code: 'ELEMENT_NOT_ACTIONABLE' } });
      const unknown = new InputBudget('press', 100, (pending) => pending, new AbortController().signal);
      await expect(unknown.send(covered(true))).rejects.toMatchObject({ failure: { code: 'ELEMENT_NOT_ACTIONABLE' } });
      const partial = new InputBudget('press', 100, (pending) => pending, new AbortController().signal);
      await partial.send(async () => ok(null));
      await expect(partial.send(covered(false))).rejects.toMatchObject({ failure: { code: 'ELEMENT_NOT_ACTIONABLE' } });
      expect(partial.hasSent).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      await expect(unsent.send(async () => ok(null))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await expect(unknown.send(async () => ok(null))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });

      let held = false;
      await expect(new InputBudget('longPress', 2_000, (pending) => pending, new AbortController().signal).send(async () => ok((held = true)), 3_000)).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringMatching(/^longPress needs more than 3000 ms, but only 1950 ms of its timeout are left/),
      });
      await expect(new InputBudget('drag', 1_020, (pending) => pending, new AbortController().signal).send(async () => ok((held = true)), 1_000)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(held).toBe(false);

    } finally {
      vi.useRealTimers();
    }
  });

  it('runs a read with what is left of its budget, and reports one cut off after an input as possibly committed', async () => {
    const hung = () => new Promise<never>(() => undefined);
    vi.useFakeTimers();
    try {
      await expect(new InputBudget('snapshot', 300, (pending) => pending, new AbortController().signal).read(async () => ok('tree'))).resolves.toBe('tree');

      const cut = new InputBudget('snapshot', 200, (pending) => pending, new AbortController().signal).read(hung);
      const timedOut = expect(cut).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'snapshot timed out before the device answered' });
      await vi.advanceTimersByTimeAsync(200);
      await timedOut;

      const spent = new InputBudget('snapshot', 100, (pending) => pending, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(100);
      await expect(spent.read(async () => ok('late'))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: 'snapshot timed out before it was sent' });

      const dismissal = new InputBudget('keyboard dismiss', 300, (pending) => pending, new AbortController().signal);
      await dismissal.send(async () => ok(null));
      const after = dismissal.read(hung);
      const committed = expect(after).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await vi.advanceTimersByTimeAsync(300);
      await committed;
      await expect(dismissal.read(async () => ok('late'))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });

      const timedOutCall = async () => refusal('TIMEOUT', false);
      for (const kind of ['read', 'send'] as const) {
        const budget = new InputBudget('press', 300, (pending) => pending, new AbortController().signal);
        await expect(budget[kind](timedOutCall)).rejects.toMatchObject({ failure: { code: 'TIMEOUT' } });
        await budget.send(async () => ok(null));
        await expect(budget[kind](timedOutCall)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the app and the screen title as a location that is not a URL', () => {
    expect(screenLocation('com.apple.Preferences', 'General')).toBe('com.apple.Preferences / General');
    expect(screenLocation('com.apple.Preferences', undefined)).toBe('com.apple.Preferences');
    expect(screenLocation(undefined, 'General')).toBe('General');
    expect(screenLocation(undefined, undefined)).toBeUndefined();
    expect(screenLocation('My App', ' Wi-Fi  Settings ')).toBe('My App / Wi-Fi Settings');
    expect(screenLocation('com.apple.Preferences', 'General')).not.toBe(screenLocation('com.example.other', 'General'));
    expect(URL.canParse(screenLocation('com.apple.Preferences', 'General')!)).toBe(false);
  });

  it('starts each swipe drag a quarter in from the edge the content comes from, centred on the other axis', () => {
    const box = { x: 0, y: 100, width: 200, height: 400 };
    expect(swipeDrags(box, 'down', 0.5)).toEqual([{ x: 100, y: 400, dx: 0, dy: -200 }]);
    expect(swipeDrags(box, 'up', 0.5)).toEqual([{ x: 100, y: 200, dx: 0, dy: 200 }]);
    expect(swipeDrags(box, 'right', 0.5)).toEqual([{ x: 150, y: 300, dx: -100, dy: 0 }]);
    expect(swipeDrags(box, 'left', 0.5)).toEqual([{ x: 50, y: 300, dx: 100, dy: 0 }]);
  });

  it('drags 0.65 of the box at most, ending a tenth from the far edge, and splits a longer distance into equal drags', () => {
    const box = { x: 0, y: 100, width: 200, height: 400 };
    expect(swipeDrags(box, 'down', 0.65)).toEqual([{ x: 100, y: 400, dx: 0, dy: -260 }]);
    expect(swipeDrags(box, 'down', 1)).toEqual([
      { x: 100, y: 400, dx: 0, dy: -200 },
      { x: 100, y: 400, dx: 0, dy: -200 },
    ]);
  });

  describe('bringing a node into view in its scroll container', () => {
    const list = { x: 0, y: 100, width: 200, height: 400, hiddenAbove: true, hiddenBelow: true };

    it('leaves a node inside its container where it is, however far from the middle', () => {
      expect(centringDrags({ x: 0, y: 120, width: 200, height: 40 }, list, 'points')).toEqual([]);
      expect(centringDrags({ x: 0, y: 280, width: 200, height: 40 }, list, 'points')).toEqual([]);
    });

    it('drags a node cut off at an edge to the middle', () => {
      expect(centringDrags({ x: 0, y: 480, width: 200, height: 40 }, list, 'points')).toEqual([{ x: 100, y: 400, dx: 0, dy: -200 }]);
      expect(centringDrags({ x: 0, y: 80, width: 200, height: 40 }, list, 'points')).toEqual([{ x: 100, y: 200, dx: 0, dy: 200 }]);
    });

    it('counts a row flush with an edge that has content past it as cut off, and one at a list end as inside', () => {
      expect(centringDrags({ x: 0, y: 460, width: 200, height: 40 }, list, 'points')).toHaveLength(1);
      expect(centringDrags({ x: 0, y: 460, width: 200, height: 40 }, { ...list, hiddenBelow: false }, 'points')).toEqual([]);

      const dp = (px: number) => px / 2.625;
      const listWithRoundedUpBottom = { x: 0, y: dp(283), width: dp(1080), height: dp(1925), hiddenAbove: false, hiddenBelow: true };
      expect(centringDrags({ x: dp(42), y: dp(2091), width: dp(482), height: dp(117) }, listWithRoundedUpBottom, 'dp')).toHaveLength(1);
    });

    it('leaves a row a fraction of a pixel past the top of a list at its top where it is, so the list is not pulled to refresh', () => {
      const atTop = { ...list, hiddenAbove: false };
      expect(centringDrags({ x: 0, y: 99.99, width: 200, height: 40 }, atTop, 'points')).toEqual([]);
      expect(centringDrags({ x: 0, y: 460.01, width: 200, height: 40 }, { ...list, hiddenBelow: false }, 'points')).toEqual([]);
    });

    it('moves a node taller than its container only to fill the container, the shorter way', () => {
      expect(centringDrags({ x: 0, y: 300, width: 200, height: 900 }, list, 'points')).toEqual([{ x: 100, y: 400, dx: 0, dy: -200 }]);
      expect(centringDrags({ x: 0, y: -500, width: 200, height: 900 }, list, 'points')).toEqual([{ x: 100, y: 200, dx: 0, dy: 100 }]);
      expect(centringDrags({ x: 0, y: 0, width: 200, height: 900 }, list, 'points')).toEqual([]);
    });

    it('never scrolls more than the container in one move', () => {
      expect(centringDrags({ x: 0, y: 1400, width: 200, height: 40 }, list, 'points')).toEqual([
        { x: 100, y: 400, dx: 0, dy: -200 },
        { x: 100, y: 400, dx: 0, dy: -200 },
      ]);
    });

    it('sends nothing for a move shorter than the touch slop, in iOS points, Android dp, or Android pixels', () => {
      expect(centringDrags({ x: 0, y: 115, width: 200, height: 420 }, list, 'points')).toEqual([]);
      expect(centringDrags({ x: 0, y: 116, width: 200, height: 420 }, list, 'points')).toEqual([{ x: 100, y: 400, dx: 0, dy: -16 }]);
      expect(centringDrags({ x: 0, y: 111, width: 200, height: 420 }, list, 'dp')).toEqual([]);
      expect(centringDrags({ x: 0, y: 112, width: 200, height: 420 }, list, 'dp')).toEqual([{ x: 100, y: 400, dx: 0, dy: -12 }]);
      expect(centringDrags({ x: 0, y: 131, width: 200, height: 420 }, list, 'px')).toEqual([]);
      expect(centringDrags({ x: 0, y: 132, width: 200, height: 420 }, list, 'px')).toEqual([{ x: 100, y: 400, dx: 0, dy: -32 }]);
    });
  });

  it.each(['caller cancels', 'budget ends'] as const)('aborts the call in flight when the %s, and reports the partial input', async (how) => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      const budget = new InputBudget('tap', 1_000, (pending) => pending, caller.signal);
      await budget.send(async () => ok(null));
      let signal: AbortSignal | undefined;
      const second = budget.send((call) => new Promise((resolve) => {
        signal = call.signal;
        call.signal.addEventListener('abort', () => resolve(refusal('CANCELLED', false)), { once: true });
      }));
      const settled = expect(second).rejects.toMatchObject(how === 'caller cancels' ? { failure: { code: 'CANCELLED' } } : { code: 'ACTION_MAY_HAVE_COMMITTED' });
      if (how === 'caller cancels') caller.abort();
      else await vi.advanceTimersByTimeAsync(1_000);
      await settled;
      expect(signal?.aborted).toBe(true);
      expect(budget.hasSent).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
