import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { replayTrace } from '@e2e-dev/core/lib/agent/replay';
import type { RecordedAction, TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { email, makeHost, screen, trace, VIEWPORT } from '../helpers/replay-host.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setTimerTickMode('nextTimerAsync');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('replayTrace: bare-point taps and hovers', () => {
  const pin: RecordedAction = {
    name: 'tapAt',
    summary: 'tap the point (300, 60)',
    point: { x: 300, y: 60 },
    viewport: VIEWPORT,
  };

  it('replays a bare point on a matching viewport (tapAt and hoverAt) and hands off viewport-changed on resize', async () => {
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => { if ((name === 'tapAt' || name === 'hoverAt')) points.push([name, detail]); } });
    expect(await replayTrace(host, trace([pin, { ...pin, name: 'hoverAt', summary: 'hover (300, 60)' }]))).toMatchObject({ completed: true, executed: 2 });
    expect(points).toEqual([['tapAt', { x: 300, y: 60 }], ['hoverAt', { x: 300, y: 60 }]]);

    const resized = makeHost({ viewport: { width: 390, height: 844 } });
    expect(await replayTrace(resized, trace([pin]))).toMatchObject({ completed: false, executed: 0, stopReason: 'viewport-changed' });
    expect(resized.calls).toEqual([]);
  });

  it('follows the node the point was placed in, and hands off when it is gone or has no box', async () => {
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 100, y: 200, width: 400, height: 200 } };
    const points: unknown[] = [];
    const host = makeHost({ nodes: [map, email], onAction: (name, detail) => { if (name === 'tapAt') points.push(detail); } });
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.75, fy: 0.3 };
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 400, y: 260 }]);

    const missingCases: SemanticNode[][] = [[email], [{ ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map' }]];
    for (const nodes of missingCases) {
      const missing = makeHost({ nodes });
      expect(await replayTrace(missing, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
      expect(missing.calls).toEqual([]);
    }
  });

  it('waits while a target node is hidden, then taps when shown or hands off if it stays hidden', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const shown: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200, height: 200 } };
    const covered: SemanticNode = { ...shown, rect: { x: 600, y: 0, width: 200, height: 200 }, states: { hidden: true } };
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => { if (name === 'tapAt') points.push(detail); } });
    host.capture = async () => screen(host.looks.length < 3 ? [covered] : [shown]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }]);

    const stuck = makeHost({ nodes: [covered] });
    expect(await replayTrace(stuck, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(stuck.calls).toEqual([]);
    expect(stuck.looks.length).toBeGreaterThan(2);
  });

  it('waits for an offscreen node, allows a straddling node, and rejects nodes past any viewport edge or after resize', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const map = (x: number, y = 0): SemanticNode => ({ ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y, width: 200, height: 200 } });
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => { if (name === 'tapAt') points.push(detail); } });
    host.capture = async () => screen([map(host.looks.length < 3 ? 1300 : 200)]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }]);

    const straddling = makeHost({ nodes: [map(1150)], onAction: (name, detail) => { if (name === 'tapAt') points.push(detail); } });
    expect(await replayTrace(straddling, trace([{ ...pin, within: { ...within, fx: 0.9 } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }, { x: 1330, y: 100 }]);

    for (const [x, y, viewport] of [
      [1300, 0, VIEWPORT],
      [-300, 0, VIEWPORT],
      [0, -300, VIEWPORT],
      [0, 800, VIEWPORT],
      [500, 0, { width: 390, height: 844 }],
    ] as const) {
      const away = makeHost({ nodes: [map(x, y)], viewport });
      expect(await replayTrace(away, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
      expect(away.calls).toEqual([]);
    }
  });

  it('waits when pixel rounding would land outside the box, and accepts fx=1 when the rounded pixel stays inside', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.99, fy: 0.5 };
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map' };
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => { if (name === 'tapAt') points.push(detail); } });
    host.capture = async () => screen([{ ...map, rect: { x: 200, y: 0, width: host.looks.length === 1 ? 20 : 100, height: 100 } }]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 299, y: 50 }]);

    const roundedEdge: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200.015625, height: 100 } };
    const edgeHost = makeHost({ nodes: [roundedEdge] });
    expect(await replayTrace(edgeHost, trace([{ ...pin, point: { x: 400, y: 50 }, within: { target: { role: 'img', name: 'Map' }, fx: 1, fy: 0.5 } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(edgeHost.calls).toContain('tapAt');
  });

  it('keeps waiting when a positioned target found hidden turns ambiguous, and stops immediately for an unpositioned one', async () => {
    const map = (id: string, x: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y: 0, width: 200, height: 120 } });
    const positioned = makeHost({});
    positioned.capture = async () => screen(positioned.looks.length === 1
      ? [{ ...map('original', 200), states: { hidden: true } }, map('twin', 500)]
      : [map('new', 200), map('original', 800), map('twin', 500)]);
    const positionedAction = { ...pin, within: { target: { role: 'img', name: 'Map', position: { index: 0, of: 2 } }, fx: 0.5, fy: 0.5 } };
    expect(await replayTrace(positioned, trace([positionedAction]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(positioned.calls).not.toContain('tapAt');
    expect(positioned.looks.length).toBeGreaterThan(2);

    const boxless: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map' };
    const unpositioned = makeHost({});
    unpositioned.capture = async () => screen(unpositioned.looks.length === 1 ? [boxless] : [boxless, map('other', 200)]);
    expect(await replayTrace(unpositioned, trace([{ ...pin, within: { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(unpositioned.calls).not.toContain('tapAt');
  });

  it('waits for a hidden test-id target to return, and never taps a same-named control in its place', async () => {
    const main: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', testId: 'map-main', rect: { x: 200, y: 0, width: 200, height: 120 } };
    const gone: SemanticNode = { ...main, states: { hidden: true } };
    const twin: SemanticNode = { ref: { id: 'twin', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 500, y: 0, width: 200, height: 120 } };
    const second: SemanticNode = { ...twin, ref: { id: 'second', revision: 'r1' }, rect: { x: 800, y: 0, width: 200, height: 120 } };
    const within = { target: { role: 'img', name: 'Map', testId: 'map-main' }, fx: 0.5, fy: 0.5 };
    const looks = [[gone, twin], [twin], [twin, second], [main, twin, second]];
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => { if (name === 'tapAt') points.push(detail); } });
    host.capture = async () => screen(looks[Math.min(host.looks.length, looks.length) - 1]!);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 60 }]);
    expect(host.looks).toHaveLength(looks.length);

    const churned = makeHost({ nodes: [{ ...twin, testId: 'map-next' }] });
    expect(await replayTrace(churned, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(churned.calls).toEqual([]);
  });

  it('never places the point from an earlier look once the node turns up hidden', async () => {
    const within = { target: { role: 'img', name: 'Map', position: { index: 0, of: 2 } }, fx: 0.5, fy: 0.5 };
    const map = (id: string, x: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y: 0, width: 200, height: 200 } });
    const host = makeHost({});
    host.capture = async () => screen(host.looks.length === 1 ? [map('a', 200), map('b', 500), map('c', 800)] : [{ ...map('a', 200), states: { hidden: true } }, map('b', 500)]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.calls).toEqual([]);
  });

  it('hands off at once when look-alikes appear without a recorded position, even with one under the recorded point', async () => {
    const map = (id: string, x: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y: 0, width: 200, height: 200 } });
    const host = makeHost({ nodes: [map('a', 0), map('b', 200)] });
    expect(await replayTrace(host, trace([{ ...pin, within: { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).toEqual([]);
    expect(host.looks).toHaveLength(1);
  });

  it('scrolls the viewport or the recorded list, and hands off instead of scrolling the viewport for a lost list', async () => {
    const list: SemanticNode = { ref: { id: 'l', revision: 'r1' }, role: 'list', name: 'Ledger', rect: { x: 0, y: 0, width: 1280, height: 700 } };
    const target = { role: 'list', name: 'Ledger' };
    for (const action of [
      { name: 'scroll', summary: 's', direction: 'down' },
      { name: 'scrollUntil', summary: 's', text: 'Row 333', direction: 'down' },
    ] as const) {
      const scrolled: unknown[] = [];
      const onAction = (_name: string, detail: unknown) => { scrolled.push(detail); };
      expect(await replayTrace(makeHost({ nodes: [list], onAction }), trace([action, { ...action, target }]))).toMatchObject({ completed: true, executed: 2 });
      expect(scrolled).toMatchObject(action.name === 'scroll' ? [{ t: undefined }, { t: { id: 'l' } }] : [{ list: undefined }, { list: { id: 'l' } }]);

      for (const nodes of [[email], [list, { ...list, ref: { id: 'twin', revision: 'r1' } }]]) {
        const lost = makeHost({ nodes });
        expect(await replayTrace(lost, trace([{ ...action, target }]))).toMatchObject({ completed: false, executed: 0, stopReason: nodes.length === 1 ? 'target-not-found' : 'target-ambiguous' });
        expect(lost.calls).toEqual([]);
      }
    }
  });
});

describe('replayTrace: bare-point drags', () => {
  it('replays a bare-point drag as recorded on a matching viewport, and hands off viewport-changed on resize', async () => {
    const shape: RecordedAction = {
      name: 'dragAt',
      summary: 'drag from (100, 100) to (300, 100)',
      from: { point: { x: 100, y: 100 } },
      to: { point: { x: 300, y: 100 } },
      viewport: VIEWPORT,
    };
    const drags: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => { if (name === 'dragAt') drags.push(detail); } });
    expect(await replayTrace(host, trace([shape]))).toMatchObject({ completed: true, executed: 1 });
    expect(drags).toEqual([{ from: { x: 100, y: 100 }, to: { x: 300, y: 100 } }]);
    const resized = makeHost({ viewport: { width: 390, height: 844 } });
    expect(await replayTrace(resized, trace([shape]))).toMatchObject({ completed: false, executed: 0, stopReason: 'viewport-changed' });
    expect(resized.calls).toEqual([]);
  });

  it('places each end of a bare-point drag inside its live box, and hands off when either end is gone', async () => {
    const board: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Board', rect: { x: 100, y: 200, width: 400, height: 200 } };
    const moved: RecordedAction = {
      name: 'dragAt',
      summary: 'drag on Board',
      from: { point: { x: 100, y: 50 }, within: { target: { role: 'img', name: 'Board' }, fx: 0.25, fy: 0.25 } },
      to: { point: { x: 300, y: 150 }, within: { target: { role: 'img', name: 'Board' }, fx: 0.75, fy: 0.75 } },
      viewport: VIEWPORT,
    };
    const drags: unknown[] = [];
    const host = makeHost({ nodes: [board, email], onAction: (name, detail) => { if (name === 'dragAt') drags.push(detail); } });
    expect(await replayTrace(host, trace([moved]))).toMatchObject({ completed: true, executed: 1 });
    expect(drags).toEqual([{ from: { x: 200, y: 250 }, to: { x: 400, y: 350 } }]);

    const gone = makeHost({ nodes: [board, email] });
    expect(await replayTrace(gone, trace([{ ...moved, to: { point: { x: 300, y: 150 }, within: { target: { role: 'img', name: 'Tray' }, fx: 0.5, fy: 0.5 } } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(gone.calls).not.toContain('dragAt');
  });

  it('replays a bare-point swipe keeping its relative path from its placed start', async () => {
    const row: SemanticNode = { ref: { id: 'r', revision: 'r1' }, role: 'button', name: 'Invoice 7', rect: { x: 0, y: 300, width: 400, height: 100 } };
    const swipe: RecordedAction = {
      name: 'swipeAt',
      summary: 'swipe Invoice 7',
      from: { point: { x: 300, y: 50 }, within: { target: { role: 'button', name: 'Invoice 7' }, fx: 0.75, fy: 0.5 } },
      to: { point: { x: 100, y: 50 }, within: { target: { role: 'img', name: 'Tray' }, fx: 0.5, fy: 0.5 } },
      viewport: VIEWPORT,
    };
    const swipes: unknown[] = [];
    const host = makeHost({ nodes: [row, email], onAction: (name, detail) => { if (name === 'swipeAt') swipes.push(detail); } });
    expect(await replayTrace(host, trace([swipe]))).toMatchObject({ completed: true, executed: 1 });
    expect(swipes).toEqual([{ from: { x: 300, y: 350 }, to: { x: 100, y: 350 } }]);
    expect(host.calls).not.toContain('dragAt');

    expect(await replayTrace(makeHost({ nodes: [email] }), trace([swipe]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    const bare: RecordedAction = { ...swipe, from: { point: { x: 300, y: 50 } }, to: { point: { x: 100, y: 50 } } };
    expect(await replayTrace(makeHost({ viewport: { width: 390, height: 844 } }), trace([bare]))).toMatchObject({ completed: false, executed: 0, stopReason: 'viewport-changed' });
  });

  it('places both drag ends on the same look when one end waits and the other moves', async () => {
    const card = (y: number): SemanticNode => ({ ref: { id: 'c', revision: 'r1' }, role: 'button', name: 'Card', rect: { x: 0, y, width: 200, height: 100 } });
    const lane: SemanticNode = { ref: { id: 'l', revision: 'r1' }, role: 'region', name: 'Done', rect: { x: 400, y: 0, width: 200, height: 400 } };
    const drag: RecordedAction = {
      name: 'dragAt',
      summary: 'drag Card to Done',
      from: { point: { x: 100, y: 50 }, within: { target: { role: 'button', name: 'Card' }, fx: 0.5, fy: 0.5 } },
      to: { point: { x: 500, y: 200 }, within: { target: { role: 'region', name: 'Done' }, fx: 0.5, fy: 0.5 } },
      viewport: VIEWPORT,
    };
    for (const waits of ['destination', 'source'] as const) {
      const drags: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => { if (name === 'dragAt') drags.push(detail); } });
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        if (captures >= 2) return screen([card(300), lane]);
        return screen(waits === 'destination' ? [card(0)] : [lane]);
      };
      expect(await replayTrace(host, trace([drag])), waits).toMatchObject({ completed: true, executed: 1 });
      expect(drags, waits).toEqual([{ from: { x: 100, y: 350 }, to: { x: 500, y: 200 } }]);
    }
  });

  describe('a drag between points whose destination is late', () => {
    const card: SemanticNode = { ref: { id: 'c', revision: 'r1' }, role: 'button', name: 'Card', rect: { x: 0, y: 0, width: 200, height: 100 } };
    const lane: SemanticNode = { ref: { id: 'l', revision: 'r1' }, role: 'region', name: 'Done', rect: { x: 450, y: 0, width: 200, height: 100 } };
    const as = (node: SemanticNode, id: string): SemanticNode => ({ ...node, ref: { id, revision: 'r1' } });
    const at = (node: SemanticNode, x: number): SemanticNode => ({ ...node, rect: { x, y: 0, width: 200, height: 100 } });
    const hidden = (node: SemanticNode): SemanticNode => ({ ...node, states: { hidden: true } });
    const withTestId = (node: SemanticNode, testId: string): SemanticNode => ({ ...node, testId });
    const twin = at(as(card, 'twin'), 220);
    const third = at(as(card, 'third'), 700);
    const moved = at(card, 25);
    const twinInPlace = as(card, 'twin');
    const firstOfTwo = { position: { index: 0, of: 2 } };
    const primary = { testId: 'card-primary' };

    interface WaitCase {
      readonly label: string;
      readonly source?: Pick<TraceTargetDescriptor, 'position' | 'testId'>;
      readonly looks: readonly (readonly SemanticNode[])[];
      readonly dragsFrom?: { readonly x: number; readonly y: number };
      readonly stops?: 'target-ambiguous' | 'target-not-found';
      readonly waitsOut?: true;
    }

    it.each<WaitCase>([
      {
        label: 'drags a positioned source once its group settles to the recorded count',
        source: firstOfTwo,
        looks: [[card, twin, third], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'keeps waiting for a positioned source when its destination is already visible',
        source: firstOfTwo,
        looks: [[card, twin, third, lane], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'waits for a positioned source to recover after being found hidden',
        source: firstOfTwo,
        looks: [[hidden(card), twin, lane], [hidden(card), twin, third, lane], [card, twin, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'refuses a look-alike under the point while a positioned source found hidden stays ambiguous',
        source: firstOfTwo,
        looks: [[hidden(card), twin, lane], [hidden(card), twinInPlace, third, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'stops on the look a unique source gains a look-alike, before the destination loads',
        looks: [[card], [at(card, 700), twinInPlace]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when a unique drop target gains a look-alike while the source loads',
        looks: [[hidden(card), lane], [card, at(lane, 900), as(lane, 'other')]],
        stops: 'target-ambiguous',
      },
      {
        label: 'keeps waiting for a unique source that leaves for a look while the destination loads',
        looks: [[card], [], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'waits for a source that is listed but hidden',
        looks: [[hidden(at(card, 300)), lane], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'waits for a destination that lies outside the viewport',
        looks: [[card, at(lane, 1300)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'still waits for an unlisted source whatever the drop targets show',
        looks: [[lane, at(as(lane, 'other'), 500)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'never drags from a control that replaced a source found by test ID while the drop target loads',
        source: primary,
        looks: [[withTestId(card, 'card-primary'), hidden(lane)], [twinInPlace, lane]],
        stops: 'target-not-found',
        waitsOut: true,
      },
      {
        label: 'stops without a drag when the destination stays outside the viewport',
        looks: [[card, at(lane, 1300)]],
        stops: 'target-not-found',
        waitsOut: true,
      },
    ])('$label', async ({ source, looks, dragsFrom, stops, waitsOut }) => {
      const drag: RecordedAction = {
        name: 'dragAt',
        summary: 'drag Card to Done',
        from: { point: { x: 100, y: 50 }, within: { target: { role: 'button', name: 'Card', ...source }, fx: 0.5, fy: 0.5 } },
        to: { point: { x: 550, y: 50 }, within: { target: { role: 'region', name: 'Done' }, fx: 0.5, fy: 0.5 } },
        viewport: VIEWPORT,
      };
      const drags: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => { if (name === 'dragAt') drags.push(detail); } });
      host.capture = async () => screen(looks[Math.min(host.looks.length, looks.length) - 1]!);

      const outcome = await replayTrace(host, trace([drag]));
      expect(outcome).toMatchObject(stops === undefined
        ? { completed: true, executed: 1 } : { completed: false, executed: 0, stopReason: stops });
      expect(drags).toEqual(stops === undefined ? [{ from: dragsFrom, to: { x: 550, y: 50 } }] : []);
      const reads = ['held-still', ...looks.slice(1).map(() => 'raw')];
      expect(host.looks.length).toBeGreaterThanOrEqual(waitsOut === true ? looks.length + 2 : looks.length);
      expect(host.looks.slice(0, waitsOut === true ? 0 : undefined)).toEqual(waitsOut === true ? [] : reads);
    });
  });
});
