import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { ReplayTarget, replayTrace, verifyEndState, type ReplayHost } from '@e2e-dev/core/lib/agent/replay';
import type { RecordedAction } from '@e2e-dev/core/lib/cache/trace';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import type { JsonValue } from '@e2e-dev/core/lib/types';
import { email, makeHost, screen, trace, upgrade, VIEWPORT, type TestHost } from '../helpers/replay-host.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setTimerTickMode('nextTimerAsync');
});
afterEach(() => {
  vi.useRealTimers();
});

const tapUpgrade: RecordedAction = {
  name: 'tap',
  summary: 'tap button "Upgrade"',
  target: { role: 'button', name: 'Upgrade' },
};

const typeEmail: RecordedAction = { name: 'type', summary: 'type "x"', target: { role: 'textbox', name: 'Email' }, value: 'x' };

describe('verifyEndState', () => {
  const saved: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'status', name: 'Marker', text: 'saved' };
  const verifySaved = (host: ReplayHost, waitMs?: number) =>
    verifyEndState(host, (live) => [...live.nodes.values()].some((node) => node.text === 'saved'), waitMs ?? 5000);

  const savedAfter = (afterMs: number, remainingMs: number): TestHost => {
    const from = Date.now() + afterMs;
    const host = makeHost({ remainingMs });
    host.capture = async () => screen(Date.now() >= from ? [upgrade, saved] : [upgrade]);
    return host;
  };

  it('passes immediately when the marker appears and fails when the budget leaves no room to retry', async () => {
    await expect(verifySaved(makeHost({ nodes: [upgrade, saved] }))).resolves.toBe(true);
    await expect(verifySaved(makeHost({ nodes: [upgrade, email], remainingMs: 50 }))).resolves.toBe(false);
  });

  it.each([false, true])('rejects a late verification capture (settle=%s)', async (settle) => {
    const host = makeHost({});
    host.capture = async () => {
      if (!settle || host.looks.at(-1) === 'held-still') vi.setSystemTime(Date.now() + 120);
      return screen([saved]);
    };
    await expect(verifyEndState(host, () => true, 100, settle)).resolves.toBe(false);
  });

  it('keeps polling after a provisional match disappears while settling', async () => {
    const host = makeHost({});
    host.capture = async () => screen(host.looks.length === 2 ? [] : [saved]);
    await expect(verifyEndState(host, (live) => live.nodes.has('m'), 1000, true)).resolves.toBe(true);
    expect(host.looks).toEqual(['raw', 'held-still', 'raw', 'held-still']);
  });

  it('returns false on observation errors and rethrows runtime hard stops', async () => {
    const failing = makeHost({});
    failing.capture = async () => { throw new Error('no surface to observe'); };
    await expect(verifySaved(failing)).resolves.toBe(false);

    const timedOut = makeHost({});
    timedOut.capture = async () => { throw new AgentError('STEP_TIMEOUT', 'out of time'); };
    await expect(verifySaved(timedOut)).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
  });

  it('waits out a slow effect during settling backoff before giving up', async () => {
    let shown = false;
    const host = makeHost({});
    host.capture = async () => {
      host.observations += 1;
      const list = host.observations >= 3 ? [upgrade, saved] : [upgrade];
      shown = host.observations >= 3;
      return screen(list);
    };
    await expect(verifySaved(host)).resolves.toBe(true);
    expect(shown).toBe(true);
  });

  it('waits past the settling backoff up to waitMs within the remaining step budget', async () => {
    const startedMs = Date.now();
    await expect(verifySaved(savedAfter(20_000, 120_000), 30_000)).resolves.toBe(true);
    expect(Date.now() - startedMs).toBe(20_000);
    const handoff = Date.now();
    await expect(verifySaved(savedAfter(20_000, 18_000), 30_000)).resolves.toBe(false);
    expect(Date.now() - handoff).toBeLessThan(18_000);
  });

  it('gives up the long end wait when waitMs expires, or immediately when the surface turns to pixels', async () => {
    const startedMs = Date.now();
    await expect(verifySaved(savedAfter(Infinity, 120_000), 30_000)).resolves.toBe(false);
    expect(Date.now() - startedMs).toBe(30_000);
    const pixelsFrom = Date.now() + 16_000;
    const blind = makeHost({ remainingMs: 120_000 });
    blind.capture = async () => (Date.now() >= pixelsFrom ? { kind: 'pixels', viewport: VIEWPORT } : screen([upgrade]));
    await expect(verifyEndState(blind, () => Date.now() >= pixelsFrom, 30_000)).resolves.toBe(false);
    expect(Date.now()).toBe(pixelsFrom);
  });
});

describe('replayTrace', () => {
  it('reads the start capture for the first look instead of observing the same screen again', async () => {
    const host = makeHost({});
    const outcome = await replayTrace(host, trace([tapUpgrade]), { initial: screen([upgrade, email]) });
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['tap']);
    expect(host.observations).toBe(0);
  });

  it('honors an edited path before a first key press', async () => {
    const host = makeHost({ remainingMs: 50 });
    const recorded = trace([{ name: 'pressKey', key: 'Enter', summary: 'submit', onPath: '/checkout' }]);
    const outcome = await replayTrace(host, recorded, { initial: { ...screen([]), path: '/other' } });
    expect(outcome.completed).toBe(false);
    expect(host.calls).toEqual([]);
  });

  it('waits through a redirect to the recorded page, and never acts on another record', async () => {
    const taps: unknown[] = [];
    const host = makeHost({ onAction: (name, target) => { if (name === 'tap') taps.push(target); } });
    const other = { ...screen([upgrade]), path: '/accounts/42' };
    const recorded = { ...screen([{ ...upgrade, ref: { id: 'recorded', revision: 'r1' } }]), path: '/accounts/41' };
    const opening = { ...trace([tapUpgrade]), startPath: '/accounts/41' };
    const later = trace([{ name: 'navigate', summary: 'open account 41', url: '/accounts/41' }, { ...tapUpgrade, onPath: '/accounts/41' }]);
    for (const replayed of [opening, later]) {
      const screens = [other, recorded];
      host.capture = async () => screens.shift() ?? recorded;
      expect(await replayTrace(host, replayed)).toMatchObject({ completed: true });
      expect(taps.splice(0)).toEqual([{ id: 'recorded' }]);

      host.capture = async () => other;
      expect(await replayTrace(host, replayed)).toMatchObject({ completed: false, stopReason: 'target-not-found' });
      expect(taps).toEqual([]);
    }
  });

  it("settles each look as far as the previous action's policy asks: held still after a tap, after the change after a fill", async () => {
    const host = makeHost({});
    const outcome = await replayTrace(
      host,
      trace([
        tapUpgrade,
        typeEmail,
        tapUpgrade,
        { name: 'typeText', summary: 'type "y"', value: 'y', replace: false },
        tapUpgrade,
        { name: 'typeSecret', summary: 'fill secret', target: { role: 'textbox', name: 'Email' }, secret: 'password' },
        tapUpgrade,
        { name: 'select', summary: 'select "Pro"', target: { role: 'textbox', name: 'Email' }, value: 'Pro' },
        tapUpgrade,
      ]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 9 });
    expect(host.looks).toEqual([
      'held-still',
      'held-still',
      'after-change',
      'held-still',
      'after-change',
      'held-still',
      'held-still',
      'held-still',
      'held-still',
    ]);
  });

  it('ends the prefix at a gap without executing it, preserving derived reasons when present', async () => {
    const host = makeHost({});
    const plain = await replayTrace(host, trace([tapUpgrade, { name: 'tool', summary: 'tool seed_cart' }, tapUpgrade]));
    expect(plain).toMatchObject({ completed: false, executed: 1, stopReason: 'gap' });
    expect(plain.derived).toBeUndefined();
    expect(host.calls).toEqual(['tap']);

    const derived = await replayTrace(
      makeHost({}),
      trace([tapUpgrade, { name: 'tool', summary: 'tool type (run-time value)', derived: 'minted-token' }, typeEmail]),
    );
    expect(derived).toMatchObject({ completed: false, executed: 1, stopReason: 'gap', derived: 'minted-token' });
  });

  describe('project tool calls', () => {
    const recordedCall = (tool: string, recorded: JsonValue): RecordedAction => ({
      name: 'callTool',
      summary: `tool ${tool}`,
      tool,
      input: {},
      outputDigest: canonicalDigest(recorded),
    });

    it("finds the next action's target on the screen as it is after a tool ran", async () => {
      const host: ReplayHost = { ...makeHost({ nodes: [] }), callTool: async () => ({ status: 'ok', output: { ok: true } }) };
      const outcome = await replayTrace(host, trace([recordedCall('read_inbox', { ok: true }), tapUpgrade]), { initial: screen([upgrade]) });
      expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'target-not-found' });
    });

    it('hands the step back without running a tool when the screen before it cannot be read or loses semantics', async () => {
      const failing: ReplayHost = {
        ...makeHost({}),
        settle: async () => { throw new Error('no surface'); },
        callTool: async () => ({ status: 'ok', output: { ok: true } }),
      };
      expect(await replayTrace(failing, trace([tapUpgrade, recordedCall('read_inbox', { ok: true })]))).toMatchObject({ executed: 1, stopReason: 'action-failed' });

      let eligible = true;
      const calls: string[] = [];
      const losing: ReplayHost = {
        ...makeHost({}),
        get traceEligible() { return eligible; },
        settle: async () => { eligible = false; },
        callTool: async () => {
          calls.push('read_inbox');
          return { status: 'ok', output: { ok: true } };
        },
      };
      expect(await replayTrace(losing, trace([tapUpgrade, recordedCall('read_inbox', { ok: true })]))).toMatchObject({ executed: 1, stopReason: 'action-failed' });
      expect(calls).toEqual([]);
    });

    it('runs a tool only once the screen the action before it changed has settled', async () => {
      const base = makeHost({});
      let looksAtTap = 0;
      const host: ReplayHost = {
        ...base,
        actions: { ...base.actions, tap: async () => { looksAtTap = base.looks.length; } },
        callTool: async () => ({ status: 'ok', output: { mailed: base.looks.length > looksAtTap } }),
      };
      const outcome = await replayTrace(host, trace([tapUpgrade, recordedCall('read_inbox', { mailed: true })]));
      expect(outcome).toMatchObject({ completed: true, executed: 2 });
    });
  });

  it('hands off with action-failed when the look before the second action throws, leaving the first action done', async () => {
    const host = makeHost({});
    host.capture = async () => { throw new Error('the surface went away'); };
    const outcome = await replayTrace(host, trace([tapUpgrade, typeEmail]), { initial: screen([upgrade, email]) });
    expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'action-failed' });
    expect(outcome.summaries).toEqual(['tap button "Upgrade"']);
    expect(host.calls).toEqual(['tap']);
    expect(host.looks).toEqual(['held-still']);
  });

  it('replays every node verb through its own grammar call, with the recorded state, files, and 1-based tabs', async () => {
    const details: unknown[] = [];
    const host = makeHost({ onAction: (_name, detail) => void details.push(detail) });
    const target = { role: 'button', name: 'Upgrade' };
    const outcome = await replayTrace(
      host,
      trace([
        { name: 'hover', summary: 'hover', target },
        { name: 'doubleTap', summary: 'double', target },
        { name: 'longPress', summary: 'long', target },
        { name: 'secondaryTap', summary: 'secondary', target },
        { name: 'scrollTo', summary: 'scroll to', target },
        { name: 'check', summary: 'uncheck', target, checked: false },
        { name: 'upload', summary: 'upload', target, paths: ['fixtures/a.txt'] },
        { name: 'back', summary: 'back' },
        { name: 'resize', summary: 'resize', size: { width: 390, height: 844 } },
        { name: 'switchTab', summary: 'switch to tab 2', tab: 1 },
        { name: 'closeTab', summary: 'close tab 2', tab: 1 },
      ]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 11, total: 11 });
    expect(host.calls).toEqual(['hover', 'doubleTap', 'longPress', 'secondaryTap', 'scrollTo', 'check', 'upload', 'back', 'resize', 'switchTab', 'closeTab']);
    expect(details[5]).toEqual({ t: { id: 'n1' }, checked: false });
    expect(details[6]).toEqual({ t: { id: 'n1' }, paths: ['fixtures/a.txt'] });
    expect(details[8]).toEqual({ width: 390, height: 844 });
    expect(details[9]).toBe(2);
    expect(details[10]).toBe(2);
  });

  it('re-finds both ends of a drag on one screen before dragging, and hands off when either end is missing', async () => {
    const dragAction: RecordedAction = { name: 'drag', summary: 'drag', target: { role: 'button', name: 'Upgrade' }, destination: { role: 'textbox', name: 'Email' } };
    const details: unknown[] = [];
    const host = makeHost({ onAction: (_name, detail) => void details.push(detail) });
    expect(await replayTrace(host, trace([dragAction]))).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['drag']);
    expect(details[0]).toEqual({ source: { id: 'n1' }, destination: { id: 'n2' } });

    const missingDest = makeHost({ nodes: [upgrade] });
    expect(await replayTrace(missingDest, trace([dragAction]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(missingDest.calls).toEqual([]);
  });

  it('does not tap a target first seen after the relocation deadline', async () => {
    const host = makeHost({});
    host.capture = async () => {
      vi.setSystemTime(Date.now() + 15_001);
      return screen([upgrade]);
    };
    expect(await replayTrace(host, trace([tapUpgrade]))).toMatchObject({ completed: false, executed: 0 });
    expect(host.calls).toEqual([]);
  });

  it('diverges with target-not-found after the 15s relocation backoff when relocation never matches', async () => {
    const host = makeHost({ nodes: [email] });
    const outcome = await replayTrace(host, trace([tapUpgrade]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.observations).toBe(32);
  });

  it('keeps looking while a positioned target is ambiguous, and diverges at once on ambiguity without a recorded position', async () => {
    const unnamed = (id: string): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'textbox' });
    const row = (fields: SemanticNode[]): SemanticNode[] => [{ ref: { id: 'row', revision: 'r1' }, role: 'listitem', name: 'Shipping', children: fields }, ...fields];
    const positioned = makeHost({ nodes: row([unnamed('a')]) });
    let captures = 0;
    positioned.capture = async () => {
      captures += 1;
      return screen(captures < 3 ? row([unnamed('a')]) : row([unnamed('a'), unnamed('b')]));
    };
    const ok = await replayTrace(positioned, trace([{ name: 'type', summary: 'type "x" into textbox in "Shipping" (2 of 2)', target: { role: 'textbox', within: 'Shipping', position: { index: 1, of: 2 } }, value: 'x' }]));
    expect(ok).toMatchObject({ completed: true, executed: 1 });
    expect(positioned.calls).toEqual(['type']);
    expect(positioned.looks).toEqual(['held-still', 'raw', 'raw']);

    const twin: SemanticNode = { ref: { id: 'n9', revision: 'r1' }, role: 'button', name: 'Upgrade' };
    const unpositioned = makeHost({ nodes: [upgrade, twin, email] });
    expect(await replayTrace(unpositioned, trace([tapUpgrade]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(unpositioned.calls).toEqual([]);
    expect(unpositioned.observations).toBeLessThan(3);
  });

  it('classifies action errors into action-failed, action-uncertain, and rethrown runtime hard stops', async () => {
    const navThenTap = trace([{ name: 'navigate', summary: 'navigate', url: '/' }, tapUpgrade]);

    const failed = makeHost({
      onAction: (name) => {
        if (name === 'tap') throw new AgentError('ACTION_FAILED', 'element detached');
      },
    });
    expect(await replayTrace(failed, navThenTap)).toMatchObject({ completed: false, executed: 1, stopReason: 'action-failed' });

    const uncertain = makeHost({
      onAction: (name) => {
        if (name === 'tap' || name === 'dismissKeyboard') {
          const cause = Object.assign(new Error('input may have reached the app'), { code: 'ACTION_MAY_HAVE_COMMITTED' });
          throw new Error('action failed', { cause });
        }
      },
    });
    expect(await replayTrace(uncertain, navThenTap)).toMatchObject({
      completed: false,
      executed: 1,
      stopReason: 'action-uncertain',
      uncertainAction: 'tap button "Upgrade"',
    });

    const edited = trace([{ name: 'dismissKeyboard', summary: 'hide keyboard' }]);
    expect(await replayTrace(uncertain, edited)).toMatchObject({
      stopReason: 'action-uncertain',
      uncertainAction: 'dismiss the keyboard',
    });

    const hardStop = makeHost({
      onAction: () => { throw new AgentError('STEP_BUDGET_EXHAUSTED', 'out of actions'); },
    });
    await expect(replayTrace(hardStop, trace([tapUpgrade]))).rejects.toMatchObject({ code: 'STEP_BUDGET_EXHAUSTED' });
  });
});

describe('replayTrace: twins on the screen', () => {
  const setUp = (id: string, testId?: string): SemanticNode => ({
    ref: { id, revision: 'r1' },
    role: 'button',
    name: 'Set up',
    ...(testId === undefined ? {} : { testId }),
  });
  const placed = { role: 'button', name: 'Set up', position: { index: 0, of: 2 } };

  it('never falls back to a viewport scroll after a truncated capture', async () => {
    let eligible = true;
    const calls: string[] = [];
    const host: ReplayHost = {
      ...makeHost({ onAction: (name) => { calls.push(name); } }),
      get traceEligible() { return eligible; },
      observe: async () => {
        eligible = false;
        return screen([]);
      },
    };
    const scroll: RecordedAction = { name: 'scroll', summary: 'scroll down', direction: 'down', target: { role: 'list', name: 'Results' } };
    expect(await replayTrace(host, trace([scroll]))).toMatchObject({ completed: false, executed: 0 });
    expect(calls).toEqual([]);
  });

  it('waits for the count when one of two recorded twins without test ids is left, and hands off if it stays alone', async () => {
    for (const index of [0, 1]) {
      const taps: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => { if (name === 'tap') taps.push(detail); } });
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        return screen(captures < 2 ? [setUp('a')] : [setUp('a'), setUp('b')]);
      };
      expect(await replayTrace(host, trace([{ name: 'tap', summary: 'tap button "Set up"', target: { ...placed, position: { index, of: 2 } } }])), `index ${index}`).toMatchObject({ completed: true, executed: 1 });
      expect(taps, `index ${index}`).toEqual([{ id: index === 0 ? 'a' : 'b' }]);
    }

    const alone = makeHost({ nodes: [setUp('a')] });
    expect(await replayTrace(alone, trace([{ name: 'tap', summary: 'tap button "Set up"', target: placed }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(alone.calls).toEqual([]);
    expect(alone.observations).toBe(32);

    const taps: unknown[] = [];
    const ahead = makeHost({ onAction: (name, detail) => { if (name === 'tap') taps.push(detail); } });
    let captures = 0;
    ahead.capture = async () => {
      captures += 1;
      return screen(captures < 2 ? [setUp('a')] : [setUp('b'), setUp('a')]);
    };
    expect(await replayTrace(ahead, trace([{ name: 'tap', summary: 'tap button "Set up"', target: placed }]))).toMatchObject({ completed: true, executed: 1 });
    expect(taps).toEqual([{ id: 'b' }]);
  });

  it('waits for a drag source still loading, whatever the destination shows on that look', async () => {
    const done = (id: string): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'button', name: 'Done' });
    const handle: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'button', name: 'Handle' };
    const drops: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => { if (name === 'drag') drops.push(detail); } });
    let captures = 0;
    host.capture = async () => {
      captures += 1;
      return screen(captures < 2 ? [done('old'), done('new')] : [handle, done('new')]);
    };
    const drag: RecordedAction = { name: 'drag', summary: 'drag', target: { role: 'button', name: 'Handle' }, destination: { role: 'button', name: 'Done' } };
    expect(await replayTrace(host, trace([drag]))).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'h' }, destination: { id: 'new' } }]);
  });

  it('waits for the count when one is left of two controls that shared the recorded test id, for a tap and a drag', async () => {
    const shared = { role: 'button', name: 'Set up', testId: 'setup', position: { index: 0, of: 2 } };
    const sequence = (host: ReturnType<typeof makeHost>) => {
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        return screen(captures < 2 ? [setUp('a', 'setup'), email] : [setUp('a', 'setup'), setUp('b', 'setup'), email]);
      };
    };
    const taps: unknown[] = [];
    const tapHost = makeHost({ onAction: (name, detail) => { if (name === 'tap') taps.push(detail); } });
    sequence(tapHost);
    expect(await replayTrace(tapHost, trace([{ name: 'tap', summary: 'tap button "Set up" (1 of 2)', target: shared }]))).toMatchObject({ completed: true, executed: 1 });
    expect(taps).toEqual([{ id: 'a' }]);

    const drops: unknown[] = [];
    const dragHost = makeHost({ onAction: (name, detail) => { if (name === 'drag') drops.push(detail); } });
    sequence(dragHost);
    expect(await replayTrace(dragHost, trace([{ name: 'drag', summary: 'drag', target: shared, destination: { role: 'textbox', name: 'Email' } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'a' }, destination: { id: 'n2' } }]);
  });

  it('keeps withinTestId when tracking a scrolling list across fresh node ids', () => {
    const list = (id: string): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'scroll-view', testId: 'items' });
    const panel = (id: string, testId: string, name: string, child: SemanticNode): SemanticNode[] => [
      { ref: { id, revision: 'r1' }, role: 'group', testId, name, children: [child] },
      child,
    ];
    const opening = screen([
      ...panel('p1', 'orders', 'Section 0', list('a')),
      ...panel('p2', 'archive', 'Archive', list('b')),
    ]);
    const target = new ReplayTarget(
      { role: 'scroll-view', testId: 'items', within: 'Section 0', withinTestId: 'orders' },
      { id: 'a', node: opening.nodes.get('a')!, screen: opening },
    ).whileScrolling();
    const scrolled = screen([
      ...panel('p1b', 'orders', 'Section 1', list('a2')),
      ...panel('p2b', 'archive', 'Archive', list('b2')),
    ]);
    expect(target.locate(scrolled.nodes)?.ref.id).toBe('a2');
    const missingOrders = screen(panel('p2c', 'archive', 'Archive', list('b3')));
    expect(target.locate(missingOrders.nodes)).toBeUndefined();
  });
});
