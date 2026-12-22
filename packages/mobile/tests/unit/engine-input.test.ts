import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, formatPinnedRef } from 'agent-device';
import { launch } from '@e2e-dev/core';
import { EngineError, type EngineCall, type LocatorExpression, type SemanticNode } from '@e2e-dev/core/engine';
import type { RawNode } from '../../src/nodes.ts';
import { ORIGIN_UNKNOWN_BOUNDS, ORIGIN_WARNING } from '../../src/errors.ts';
import { swipeDrags } from '../../src/support.ts';
import { ANDROID_APP_PACKAGE, ANDROID_ID_NODES, ANDROID_ID_SNAPSHOT, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { harness, openHandle, operation, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, observed, screenRootOf, sleep, testIdQuery, walk } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('input freshness', () => {
  beforeEach(autoAdvanceTimers);

  function form(y = 237, changes: Partial<RawNode> = {}) {
    const field: RawNode = {
      ref: '@e20', index: 1, parentIndex: 0, depth: 1, type: 'secure-text-field',
      label: 'Account', identifier: 'account', rect: { x: 40, y, width: 322, height: 49 }, ...changes,
    };
    return {
      ...SETTINGS_SNAPSHOT,
      nodes: [
        SETTINGS_NODES[0]!, field,
        { ref: '@e21', index: 2, parentIndex: 0, depth: 1, type: 'text-field', label: 'Username', identifier: 'username', rect: { x: 40, y: 218, width: 322, height: 49 } },
      ],
    };
  }

  it.each(['test', 'agent'] as const)('acts on a sliding input with one capture of its newest backend ref for %s', async (origin) => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form(2000));
    const sliding = await observed(h, 'Account');
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    h.fake.respond('capture.snapshot', () => form(126, { ref: '@e42', focused: true }));
    const startedAt = Date.now();
    await h.handle.perform!(sliding.ref, { kind: 'fill', value: 'example', sensitive: true }, { ...operation(), origin });
    expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e42', text: 'example' });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
    expect(h.fake.lastArgs('capture.snapshot')).toEqual({ interactiveOnly: false });
    expect(h.fake.methods()).not.toContain('capture.screenshot');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(origin === 'test' ? 500 : 0);
  });

  it('rejects an originally non-input target before waiting or capturing', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form(237, { type: 'button' }));
    const button = await observed(h, 'Account');
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    const startedAt = Date.now();
    await expect(h.handle.perform!(button.ref, { kind: 'fill', value: 'example', sensitive: false }, { ...operation(), origin: 'test' }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures);
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  const unclassified = (field: Partial<RawNode>, inside?: RawNode) => {
    const snapshot = form(237, { type: 'Other', ...field });
    return inside === undefined ? snapshot : { ...snapshot, nodes: [...snapshot.nodes, inside] };
  };
  const child = (type: string, label: string): RawNode =>
    ({ ref: '@e22', index: 3, parentIndex: 1, depth: 2, type, label, rect: { x: 52, y: 252, width: 101, height: 18 } });

  it.each([
    ['empty, over its placeholder', () => unclassified({}, child('StaticText', 'Ada Lovelace'))],
    ['filled', () => unclassified({ value: 'Grace' })],
  ])('acts on an unclassified iOS field, %s', async (_name, snapshot) => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', snapshot);
    const field = await observed(h, 'Account');
    await h.handle.perform!(field.ref, { kind: 'fill', value: 'example', sensitive: false }, { ...operation(), origin: 'test' });
    expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e20', text: 'example' });
  });

  it.each([
    ['childless and valueless, like a React Native Pressable', () => unclassified({})],
    ['holding a control', () => unclassified({}, child('Button', 'Clear'))],
  ])('rejects an unclassified iOS element %s', async (_name, snapshot) => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', snapshot);
    const element = await observed(h, 'Account');
    await expect(h.handle.perform!(element.ref, { kind: 'clear' }, { ...operation(), origin: 'test' }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('rejects an unclassified iOS element that gained a control before typing', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => unclassified({}, child('StaticText', 'Loading')));
    const element = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', () => unclassified({}, child('Button', 'Loading')));
    await expect(h.handle.perform!(element.ref, { kind: 'fill', value: 'example', sensitive: false }, operation()))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it.each(['test', 'agent'] as const)('paces digits in one targeted iOS fill for a %s', async (origin) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const field = { type: 'text-field', value: '(555) 123-4567' };
    h.fake.respond('capture.snapshot', () => form(237, field));
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', () => form(237, { ...field, ref: '@e42' }));
    const before = h.fake.calls.length;
    await h.handle.perform!(old.ref, { kind: 'fill', value: '9998887777', sensitive: false }, { ...operation(), origin });
    expect(h.fake.methods().slice(before)).toEqual(['capture.snapshot', 'interactions.fill']);
    expect(h.fake.lastArgs('interactions.fill')).toEqual({
      ref: '@e42', text: '9998887777', delayMs: 80,
      ...(origin === 'agent' ? { settle: true, settleQuietMs: 150 } : {}),
    });
  });

  it.each([
    ['android', 'Search', '123456', false],
    ['ios', 'Search', '123456', true],
    ['ios', 'Password', '123456', false],
    ['ios', 'Search', 'A123', false],
    ['ios', 'Search', '1', false],
  ] as const)('keeps the default pace on %s for %s filled with %s (sensitive: %s)', async (platform, name, value, sensitive) => {
    const h = harness({ platform, transition: 0 });
    await openHandle(h);
    const field = await observed(h, name);
    await h.handle.perform!(field.ref, { kind: 'fill', value, sensitive }, { ...operation(), origin: 'test' });
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: name === 'Password' ? '@e8' : '@e7', text: value });
  });

  it.each(['browserstack', 'testmu', 'revyl'])('leaves the pace to %s on iOS', async (leaseProvider) => {
    const h = harness({ transition: 0 });
    await openHandle(h, {
      resource: { binding: { client: { leaseProvider } }, runId: 'run-1', targetName: 'ios', session: 'leased' },
    });
    const field = await observed(h, 'Search');
    await h.handle.perform!(field.ref, { kind: 'fill', value: '123456', sensitive: false }, { ...operation(), origin: 'test' });
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: '@e7', text: '123456' });
  });

  it('leaves the prefilled value alone when the digit delays would exhaust the timeout', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const field = await observed(h, 'Search');
    const action = { kind: 'fill', value: '50000', sensitive: false } as const;
    await expect(h.handle.perform!(field.ref, action, { ...operation(), timeoutMs: 320 })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/fill needs more than 320 ms.*Raise the timeout/),
    });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('refreshes an unchanged input even when the transition shortcut skips the wait', async () => {
    const h = harness();
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, { ...operation(), origin: 'test' });
    const search = await observed(h, 'Search');
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.label === 'Search' ? { ...node, ref: '@e42' } : node) }));
    const startedAt = Date.now();
    await h.handle.perform!(search.ref, { kind: 'clear' }, { ...operation(), origin: 'test' });
    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: '@e42', text: '' });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures + 1);
  });

  it.each([
    ['missing', () => ({ ...form(), nodes: [SETTINGS_NODES[0]!] })],
    ['different identifier', () => form(237, { identifier: 'other' })],
    ['truncated', () => ({ ...form(), truncated: true })],
    ['non-editable', () => form(237, { type: 'button' })],
    ['no longer secure', () => form(237, { type: 'text-field' })],
    ['disabled', () => form(237, { enabled: false })],
    ['hidden', () => form(237, { visibleToUser: false })],
  ] as const)('rejects a %s target without dispatching or exposing the value', async (_name, snapshot) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', snapshot);
    const failure = h.handle.perform!(old.ref, { kind: 'fill', value: 'not-for-diagnostics', sensitive: true }, operation());
    await expect(failure).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    await expect(failure).rejects.not.toThrow('not-for-diagnostics');
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('fills the identical OTP input nearest the observed one', async () => {
    const h = harness();
    await openHandle(h);
    const digits = (refs: readonly string[], shift: number) => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        SETTINGS_NODES[0]!,
        ...refs.map((ref, index) => ({ ref, index: index + 1, parentIndex: 0, depth: 1, type: 'text-field', label: 'Digit', rect: { x: 40, y: 100 + index * 100 + shift, width: 49, height: 49 } })),
      ],
    });
    h.fake.respond('capture.snapshot', () => digits(['@e20', '@e21'], 0));
    const snapshot = await h.handle.observe!({}, operation());
    const target = [...walk(snapshot.root)].filter((node) => node.name === 'Digit')[1]!;
    h.fake.respond('capture.snapshot', () => digits(['@e41', '@e42'], 10));
    await h.handle.perform!(target.ref, { kind: 'fill', value: '7', sensitive: false }, { ...operation(), origin: 'test' });
    expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e42', text: '7' });
  });

  it('does not send input if the preflight consumed the input budget', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('capture.snapshot', async () => { await sleep(600); return form(); });
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, { ...operation(), timeoutMs: 500 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('does not capture or send a fill after its transition wait is cancelled', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const search = await observed(h, 'Search');
    const captures = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    const controller = new AbortController();
    const pending = h.handle.perform!(search.ref, { kind: 'fill', value: 'example', sensitive: false }, { ...operation(controller.signal), origin: 'test' });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(captures);
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('does not dispatch when aborted during the preflight capture', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => form());
    const old = await observed(h, 'Account');
    const controller = new AbortController();
    h.fake.respond('capture.snapshot', async () => { controller.abort(); return form(); });
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, operation(controller.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });
});

describe('deterministic actions', () => {
  const test = (): EngineCall => ({ ...operation(), origin: 'test' });

  beforeEach(autoAdvanceTimers);

  function composer(focused: boolean, ref = '@e7') {
    return {
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map(node => node.label === 'Search' ? { ...node, identifier: 'composer', focused, ref } : node),
    };
  }

  it('keeps the iOS caret on refocus but still taps and switches fields without a second wait', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const form = composer(true);
    h.fake.respond('capture.snapshot', () => ({
      ...form,
      nodes: [...form.nodes, { ref: '@e20', index: 20, type: 'text-field', label: 'Subject', rect: { x: 20, y: 185, width: 180, height: 30 } }],
    }));
    await vi.advanceTimersByTimeAsync(120);
    const [field] = await h.handle.locate!(testIdQuery('composer'), test());
    await h.handle.perform!(field!.ref, { kind: 'focus' }, test());
    await h.handle.perform!(field!.ref, { kind: 'focus' }, test());
    expect(h.fake.methods()).not.toContain('interactions.press');
    await h.handle.perform!(field!.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e7' });

    const subject = await observed(h, 'Subject');
    const start = Date.now();
    await h.handle.perform!(subject.ref, { kind: 'focus' }, test());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e20' });
    expect(Date.now() - start).toBe(0);
  });

  it('preserves focus acquired after tapping a placeholder even if the first read is slow', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => composer(false));
    const placeholder = await observed(h, 'About');
    await h.handle.perform!(placeholder.ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', async () => { await sleep(150); return composer(false); });
    const field = await observed(h, 'Search');
    h.fake.respond('capture.snapshot', () => composer(true));
    await expect(h.handle.perform!(field.ref, { kind: 'focus' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    const current = await observed(h, 'Search');
    await h.handle.perform!(current.ref, { kind: 'focus' }, test());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e4' });
  });

  it('refocuses an unmoved field that lost focus while the previous action settled', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => composer(true));
    const other = await observed(h, 'About');
    await h.handle.perform!(other.ref, { kind: 'tap' }, test());
    const field = await observed(h, 'Search');
    h.fake.respond('capture.snapshot', () => composer(false, '@e42'));
    await expect(h.handle.perform!(field.ref, { kind: 'focus' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    const current = await observed(h, 'Search');
    await h.handle.perform!(current.ref, { kind: 'focus' }, test());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e42' });
  });

  it('lets the scoped locator find a second row when another identical field moves into its place', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const row = (index: number, y: number): RawNode[] => {
      const rect = { x: 40, y, width: 160, height: 40 };
      return [
        { type: 'cell', identifier: `row-${index}`, index, parentIndex: 0, depth: 1, rect },
        { type: 'text-field', label: 'Quantity', index: index + 1, parentIndex: index, depth: 2, rect, ref: `@e${index + 1}`, focused: index === 9 },
      ];
    };
    let offset = 0;
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...SETTINGS_NODES.slice(0, 7), ...row(7, 220 + offset), ...row(9, 280 + offset)],
    }));
    const quantity = () => h.handle.locate!({
      kind: 'query', scope: testIdQuery('row-9'),
      query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true } },
    }, test());
    const before = await observed(h, 'About');
    await h.handle.perform!(before.ref, { kind: 'tap' }, test());
    const [target] = await quantity();
    offset = 60;
    await expect(h.handle.perform!(target!.ref, { kind: 'focus' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    const [next] = await quantity();
    await h.handle.perform!(next!.ref, { kind: 'focus' }, test());
    expect(h.fake.methods().filter(method => method === 'interactions.press')).toHaveLength(1);
  });

  it('reports mobile debug phases without device arguments, counting only actual waits and dispatches', async () => {
    const h = harness({ transition: 120 });
    const timings: [string, number][] = [];
    await h.start();
    await h.open({ onTiming: (phase, ms) => timings.push([phase, ms]) });
    await h.handle.openApp!({ restart: true }, operation());
    const root = await screenRootOf(h);
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await sleep(2_000);
    const field = await observed(h, 'Search');
    await h.handle.perform!(field.ref, { kind: 'fill', value: 'private-value', sensitive: true }, test());

    expect(timings.filter(([phase]) => phase === 'mobile.wait.transition')).toEqual([['mobile.wait.transition', 120]]);
    expect(timings.filter(([phase]) => phase === 'mobile.snapshot')).toHaveLength(
      h.fake.methods().filter((method) => method === 'capture.snapshot').length,
    );
    expect(timings.filter(([phase]) => phase !== 'mobile.snapshot').map(([phase]) => phase))
      .toEqual(['mobile.launch', 'mobile.wait.transition', 'mobile.swipe', 'mobile.relocate', 'mobile.input']);
  });

  it('keeps device errors intact when the timing listener throws', async () => {
    const h = harness();
    await h.start();
    const listener = vi.fn(() => { throw new Error('diagnostic failure'); });
    await h.open({ onTiming: listener });
    await h.handle.openApp!({ restart: true }, operation());
    const root = await screenRootOf(h);
    h.fake.respond('interactions.pan', () => { throw new Error('scroll failed'); });
    await expect(h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation())).rejects.toThrow('scroll failed');
    expect(listener).toHaveBeenCalledWith('mobile.swipe', expect.any(Number));
  });

  it('keeps agent-origin screen swipes immediate with driver settling', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('interactions.pan')).toMatchObject({ dx: 0, dy: expect.any(Number), durationMs: 400, settle: true, settleQuietMs: 150 });
  });

  it.each([
    ['tap', { kind: 'tap' }, 'interactions.press'],
    ['doubleTap', { kind: 'doubleTap' }, 'interactions.press'],
    ['swipeTo', { kind: 'swipeTo', target: { x: 10, y: 300 } }, 'interactions.swipe'],
  ] as const)('waits out the remaining transition budget before a test %s at a point', async (_name, action, method) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(30);

    await h.handle.performAt!({ x: 10, y: 20 }, action, test());

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.calls.filter((call) => call.method === method)).toHaveLength(method === 'interactions.press' ? 2 : 1);
  });

  it('sends no point tap when its timeout covers only the rest of the transition', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(30);

    await expect(h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, { ...test(), timeoutMs: 90 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press')).toHaveLength(1);
  });

  it('sends a point at once when the screen was read after the last action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    await observed(h, 'About');
    const readAt = Date.now();

    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, test());

    expect(Date.now() - readAt).toBeLessThan(60);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press')).toHaveLength(2);
  });

  it('keeps agent-origin point actions immediate', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const startedAt = Date.now();

    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, operation());

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 10, y: 20, settle: true, settleQuietMs: 150 });
  });

  it('does not tap at a point whose transition wait was cancelled', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const controller = new AbortController();
    const pending = h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, { ...test(), signal: controller.signal });
    setTimeout(() => controller.abort(), 20);

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('ends a point tap transition at its action budget without tapping', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const startedAt = Date.now();

    await expect(h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    await sleep(200);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('counts captures between consecutive screen swipes toward the transition budget', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const screen = await screenRootOf(h);
    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    const firstSwipeAt = Date.now();
    h.fake.respond('capture.snapshot', async () => { await sleep(50); return SETTINGS_SNAPSHOT; });
    const nextScreen = await screenRootOf(h);

    await h.handle.perform!(nextScreen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());

    expect(Date.now() - firstSwipeAt).toBe(170);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(2);
  });

  it('shortens only repeat swipes, counting the read and preserving the next transition', async () => {
    const h = harness({ transition: 1_500 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
    const start = Date.now();
    await h.handle.perform!(screen.ref, swipe, test());
    expect(Date.now() - start).toBe(1_500);
    await sleep(200);
    await h.handle.perform!(screen.ref, { ...swipe, continuation: true }, test());
    expect(Date.now() - start).toBe(2_000);
    await h.handle.perform!(screen.ref, swipe, test());
    expect(Date.now() - start).toBe(3_500);
  });

  it('never extends a transition shorter than the repeat interval for a repeat swipe', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
    await h.handle.perform!(screen.ref, swipe, test());
    const start = Date.now();
    await h.handle.perform!(screen.ref, { ...swipe, continuation: true }, test());
    expect(Date.now() - start).toBe(120);
  });

  it('does not dispatch a repeat swipe when the remaining deadline cannot fit the interval', async () => {
    const h = harness({ transition: 1_500 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
    await h.handle.perform!(screen.ref, swipe, test());
    await expect(h.handle.perform!(screen.ref, { ...swipe, continuation: true }, { ...test(), timeoutMs: 200 }))
      .rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods().filter((method) => method === 'interactions.pan')).toHaveLength(1);
  });

  it('rejects an already cancelled screen swipe without starting its transition wait', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const controller = new AbortController();
    controller.abort();
    const startedAt = Date.now();

    await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it('ends a screen-swipe transition at its action budget without sending a gesture', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    await sleep(200);
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it.each([20, 20.5])('does not send a %s ms capped screen swipe when its timer wakes before the wall-clock deadline', async (timeoutMs) => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const timerNow = Date.now;
    const startedAt = timerNow();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => startedAt + Math.max(0, timerNow() - startedAt - 1));
    try {
      await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), timeoutMs })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', retryable: false });
      expect(Date.now() - startedAt).toBeLessThan(timeoutMs);
      expect(h.fake.methods()).not.toContain('interactions.pan');
    } finally {
      clock.mockRestore();
    }
  });

  it('sends a screen swipe when its action budget can accommodate the full transition', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 20 }, { ...test(), timeoutMs: 200 });

    expect(Date.now() - startedAt).toBe(160);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(1);
  });

  it('reports cancellation when the caller aborts a capped transition wait', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const controller = new AbortController();
    const pending = h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), signal: controller.signal, timeoutMs: 20 });
    setTimeout(() => controller.abort(), 10);

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it('ends an arriving control transition at its action budget without tapping', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  async function tapsAtOnce(h: Harness, node: SemanticNode, expected: unknown): Promise<void> {
    vi.setTimerTickMode('manual');
    try {
      const pending = h.handle.perform!(node.ref, { kind: 'tap' }, test());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBe(0);
      expect(h.fake.lastArgs('interactions.press')).toEqual(expected);
      await pending;
    } finally {
      vi.setTimerTickMode('nextTimerAsync');
    }
  }

  it('acts at once and without settling on a control that was already on screen before the last action', async () => {
    const h = harness();
    await openHandle(h);
    await observed(h, 'About');
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const looks = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(looks + 1);
  });

  it('gives a control that came with the last action the transition budget before acting on it', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } },
      ],
    }));
    const startedAt = Date.now();
    const submit = await observed(h, 'Submit');
    await h.handle.perform!(submit.ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e11' });
  });

  it('acts on a control that came with the last action where a fresh snapshot lists it once the budget has passed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const submit = (y: number, ref: string) => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref, index: 10, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Submit', identifier: 'submit', rect: { x: 0, y, width: 390, height: 44 } },
      ],
    });
    h.fake.respond('capture.snapshot', () => submit(2000, '@e11'));
    const inFlight = await observed(h, 'Submit');
    h.fake.respond('capture.snapshot', () => submit(600, '@e42'));
    await h.handle.perform!(inFlight.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e42' });

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => submit(600, '@e42'));
    const landed = await observed(h, 'Submit');
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    const presses = h.fake.methods().filter((method) => method === 'interactions.press').length;
    await expect(h.handle.perform!(landed.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(presses);
  });

  it('does not tap a recycled ref when a native button becomes a tab during relocation', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...SETTINGS_NODES, { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Chat' }],
    }));
    const chat = await observed(h, 'Chat');
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e10', index: 10, parentIndex: 0, depth: 1, type: 'tab-bar' },
        { ref: '@e12', index: 11, parentIndex: 10, depth: 2, type: 'button', label: 'Chat' },
        { ref: '@e11', index: 12, parentIndex: 10, depth: 2, type: 'button', label: 'Orders' },
      ],
    }));
    const presses = h.fake.methods().filter((method) => method === 'interactions.press').length;
    await expect(h.handle.perform!(chat.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(presses);

    await h.handle.perform!((await observed(h, 'Chat')).ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e12' });
  });

  it.each(
    [['tap', 'measured'], ['fill', 'measured'], ['type', 'measured'], ['focused character', 'measured'], ['tap', 'tree']] as const,
  )('reobserves after %s when %s keyboard state changes before the control moves', async (action, signal) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const visible = signal === 'measured'
      ? { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible' as const, frame: { x: 0, y: 580, width: 390, height: 264 } } }
      : { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, { index: 11, ref: '@keyboard', type: 'Keyboard', rect: { x: 0, y: 580, width: 390, height: 264 } }] };
    const search = await observed(h, 'Search');
    if (action === 'type') await h.handle.keyboard!.type({ text: 'blue', replace: false }, test());
    else if (action === 'focused character') await h.handle.keyboard!.press({ key: 'a' }, test());
    else if (action === 'fill') await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
    else await h.handle.perform!(search.ref, { kind: action }, test());
    h.fake.respond('capture.snapshot', () => visible);
    const stale = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({
      ...visible,
      nodes: visible.nodes.map(node => node.identifier === 'ABOUT' || node.label === 'About'
        ? { ...node, ref: '@e42', rect: { x: 0, y: 200, width: 390, height: 44 } } : node),
    }));
    await h.handle.perform!(stale.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e42' });
  });

  it('reobserves after a keyboard dismiss hides the keyboard before the control moves', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visible', frame: { x: 0, y: 580, width: 390, height: 264 } } }));
    await observed(h, 'Search');
    await h.surface.dismissKeyboard(test().signal, h.surface.inputBudget('keyboard dismiss', test()));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    const stale = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' },
      nodes: SETTINGS_NODES.map(node => node.identifier === 'ABOUT' || node.label === 'About'
        ? { ...node, ref: '@e42', rect: { x: 0, y: 200, width: 390, height: 44 } } : node),
    }));
    await h.handle.perform!(stale.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e42' });
  });

  it.each(['type', 'fill'] as const)('keeps unchanged controls immediate after %s when keyboard state is unchanged', async action => {
    for (const visible of [false, true]) {
      const h = harness({ transition: 120 });
      await openHandle(h);
      await sleep(150);
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT,
        keyboard: visible ? { kind: 'visible', frame: { x: 0, y: 580, width: 390, height: 264 } } : { kind: 'absent' },
      }));
      const search = await observed(h, 'Search');
      if (action === 'type') await h.handle.keyboard!.type({ text: 'blue', replace: false }, test());
      else await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
      await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
    }
  });

  it('gives a control that moved with the last action the budget too, and skips it once the budget has elapsed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) =>
        node.identifier === 'ABOUT' || node.label === 'About' ? { ...node, rect: { x: 0, y: 300, width: 390, height: 44 } } : node,
      ),
    }));
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    await sleep(150);
    await tapsAtOnce(h, await observed(h, 'About'), { ref: '@e4' });
  });

  it('fills, goes back, and taps at a point without settling; the agent keeps the settle path', async () => {
    const h = harness();
    await openHandle(h);
    await sleep(0);
    const search = await observed(h, 'Search');
    await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
    expect(h.fake.lastArgs('interactions.fill')).toEqual({ ref: '@e7', text: 'blue' });
    await h.handle.back!(test());
    expect(h.fake.lastArgs('command.back')).toEqual({});
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 10, y: 20 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'doubleTap' }, test());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 10, y: 20, count: 2 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'longPress', durationMs: 700 }, test());
    expect(h.fake.lastArgs('interactions.longPress')).toEqual({ x: 10, y: 20, durationMs: 700 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'longPress' }, test());
    expect(h.fake.lastArgs('interactions.longPress')).toEqual({ x: 10, y: 20, durationMs: 1000 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 10, y: 300 } }, test());
    expect(h.fake.lastArgs('interactions.swipe')).toEqual({ from: { x: 10, y: 20 }, to: { x: 10, y: 300 }, postGestureStabilization: false });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 10, y: 300 }, durationMs: 400 }, test());
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 10, y: 20, dx: 0, dy: 280, durationMs: 400 });
    expect(h.handle.pointerActions).toEqual({ kinds: ['tap', 'doubleTap', 'longPress', 'swipeTo'] });

    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(), origin: 'agent' });
    expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4', settle: true, settleQuietMs: 150 });
    const presses = h.fake.calls.filter((call) => call.method === 'interactions.press');
    expect(presses).not.toHaveLength(0);
    expect(presses.every((call) => call.signal instanceof AbortSignal)).toBe(true);
  });

  it('sends a screen or node swipe as one timed drag for a test and for the agent', async () => {
    const h = harness({ settle: false });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    const step = test();
    const agent: EngineCall = { ...operation(), origin: 'agent' };

    const drag = { x: expect.any(Number), y: expect.any(Number), dx: 0, dy: expect.any(Number), durationMs: 400 };

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, step);
    expect(h.fake.lastArgs('interactions.pan')).toEqual(drag);
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, step);
    expect(h.fake.lastArgs('interactions.pan')).toEqual(drag);

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, agent);
    expect(h.fake.lastArgs('interactions.pan')).toEqual(drag);
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, agent);
    expect(h.fake.lastArgs('interactions.pan')).toEqual(drag);
    expect(h.fake.methods()).not.toContain('interactions.scroll');
    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it('re-reads a control until it rests before a test acts on it after a gesture that skipped the stabilization wait', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      const y = reads === 1 ? 150 : 180;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e4' ? { ...node, rect: { ...node.rect!, y } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    expect(reads).toBe(3);
    expect(h.fake.methods().slice(-2)).toEqual(['capture.snapshot', 'interactions.press']);

    reads = 10;
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    expect(reads).toBe(10);
  });

  it('re-reads a control until it rests after a split swipe that failed once its first drag went out', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');

    h.fake.respond('interactions.pan', () => sleep(700));
    await expect(
      h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, { ...test(), timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });

    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      const y = reads === 1 ? 150 : 180;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e4' ? { ...node, rect: { ...node.rect!, y } } : node)) };
    });
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    expect(reads).toBe(3);
    expect(h.fake.methods().slice(-2)).toEqual(['capture.snapshot', 'interactions.press']);
  });

  it('keeps the input checks on every re-read, so a field that turned disabled after a gesture is never filled', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const search = await observed(h, 'Search');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      const field = reads === 1 ? {} : { enabled: false };
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e7' ? { ...node, ...field, rect: { ...node.rect!, y: 220 + reads * 10 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await expect(h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
    });
    expect(h.fake.methods()).not.toContain('interactions.fill');
  });

  it('stops re-reading a moving control once the action budget cannot fit another poll, and sends nothing', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e4' ? { ...node, rect: { ...node.rect!, y: 120 + reads * 10 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 150 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('re-reads a control before a node swipe too, so the swipe starts from where the control rests', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.ref === '@e10' ? { ...node, rect: { ...node.rect!, y: 350 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    expect(reads).toBe(3);
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 650, dx: 0, dy: -200, durationMs: 400 });
  });

  const ORIGIN_UNKNOWN_SNAPSHOT = { ...SETTINGS_SNAPSHOT, warnings: [ORIGIN_WARNING] };
  const ORIGIN_UNKNOWN_SWIPE = `perform swipe failed: the ${ORIGIN_UNKNOWN_BOUNDS} Nothing was sent. Swipe the screen with screen.swipe({ direction }), or between screen points with screen.swipe({ from, to }) not taken from those bounds.`;

  it('refuses a node swipe aimed from a capture that could not place its window on the screen, and sends nothing', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    const scroller = await observed(h, 'Scroller');

    const refused = { code: 'NOT_ACTIONABLE', retryable: false, message: ORIGIN_UNKNOWN_SWIPE };
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test())).rejects.toMatchObject(refused);
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.65, durationMs: 800 }, test())).rejects.toMatchObject(refused);
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });

  it('fails a point swipe agent-device refuses as off its viewport as NOT_ACTIONABLE, naming duration only when the keyboard cut an untimed swipe', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    const refuse = (viewport: { width: number; height: number }, point: { x: number; y: number }) => (): never => {
      throw new AppError('INVALID_ARGS', `Gesture point (${point.x}, ${point.y}) is outside the usable area of the ${viewport.width}x${viewport.height} viewport`, {
        reason: 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS',
        viewport: { x: 0, y: 0, ...viewport },
        sample: { offsetMs: 100, point },
        hint: 'Use the coordinate units snapshot reports: points on Apple platforms, not screenshot pixels.',
      });
    };
    const swipe = (durationMs?: number, context = test()) =>
      h.handle.performAt!({ x: 201, y: 261 }, { kind: 'swipeTo', target: { x: 201, y: 610 }, ...(durationMs === undefined ? {} : { durationMs }) }, context);
    const refusedWith = async (respond: () => never, durationMs: number | undefined, hint: RegExp) => {
      h.fake.respond('interactions.swipe', respond);
      h.fake.respond('interactions.pan', respond);
      const failure = swipe(durationMs);
      await expect(failure).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
      await expect(failure).rejects.toThrow(hint);
    };
    const keyboardHint = /Hint: Nothing was sent\. The open soft keyboard cuts the 844-point screen .*pass duration to send the path as given, across the keyboard\.$/;
    const ownHint = /viewport Hint: Use the coordinate units/;

    await refusedWith(refuse({ width: 390, height: 500 }, { x: 201, y: 610 }), undefined, keyboardHint);
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 201, y: 610 }), 100, ownHint);
    h.fake.respond('interactions.swipe', refuse({ width: 390, height: 500 }, { x: 201, y: 610 }));
    await expect(swipe(undefined, operation())).rejects.toThrow(/soft keyboard cuts the 844-point screen .*dismiss the keyboard first, or end the swipe above it\.$/);
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 0, y: 400 }), undefined, ownHint);
    await refusedWith(refuse({ width: 390, height: 500 }, { x: 603, y: 1800 }), undefined, ownHint);
    await refusedWith(refuse({ width: 390, height: 844 }, { x: 201, y: 5000 }), undefined, ownHint);
    await refusedWith(refuse({ width: 389.5, height: 500 }, { x: 201, y: 610 }), undefined, ownHint);
  });

  it('sends the same node swipe when the capture carries only part of the origin warning', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, warnings: ['This snapshot cannot establish the window origin on screen.'] }));
    const scroller = await observed(h, 'Scroller');

    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    expect(h.fake.lastArgs('interactions.pan')).toEqual({ ...swipeDrags(scroller.rect!, 'down', 0.5)[0], durationMs: 400 });
  });

  it('refuses a node swipe when only the re-read that supplied its bounds lost the window origin', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: ORIGIN_UNKNOWN_SWIPE,
    });
    expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(1);
  });

  describe('scroll containers', () => {
    const LIST_SNAPSHOT = {
      ...SETTINGS_SNAPSHOT,
      nodes: [
        { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
        { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'ScrollView', rect: { x: 0, y: 100, width: 390, height: 600 } },
        { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'button', label: 'Row 5', rect: { x: 0, y: 380, width: 390, height: 40 } },
        { ref: '@e4', index: 3, parentIndex: 1, depth: 2, type: 'button', label: 'Row 9', rect: { x: 0, y: 650, width: 390, height: 40 } },
        { ref: '@e5', index: 4, parentIndex: 0, depth: 1, type: 'button', label: 'Continue', rect: { x: 0, y: 760, width: 390, height: 60 } },
        { ref: '@e6', index: 5, parentIndex: 1, depth: 2, type: 'button', label: 'Row 12', rect: { x: 0, y: 680, width: 390, height: 20 } },
        { ref: '@e7', index: 6, parentIndex: 1, depth: 2, type: 'button', label: 'Row 1', rect: { x: 0, y: 100, width: 390, height: 40 } },
        { ref: '@e8', index: 7, parentIndex: 1, depth: 2, type: 'button', label: 'Row 13', rect: { x: 0, y: 680, width: 390, height: 40 } },
        { ref: '@e9', index: 8, parentIndex: 1, depth: 2, type: 'button', label: 'Card', rect: { x: 0, y: 650, width: 390, height: 400 } },
      ],
    };

    const hiddenPast = (above: boolean, below: boolean) => ({
      ...LIST_SNAPSHOT,
      nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, hiddenContentAbove: above, hiddenContentBelow: below } : node)),
    });

    const LIST_DOWN = { x: 195, y: 550, dx: 0, dy: -300, durationMs: 400 };

    async function listHarness(snapshot: object = LIST_SNAPSHOT): Promise<Harness> {
      const h = harness({ settle: false, transition: 0 });
      h.fake.respond('capture.snapshot', () => snapshot);
      await openHandle(h);
      return h;
    }

    const pans = (h: Harness) => h.fake.calls.filter((call) => call.method === 'interactions.pan').map((call) => call.args);

    it('swipes the scroll container under the screen centre on a screen swipe', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([LIST_DOWN]);
    });

    it('swipes a node across its box, whether it is inside a scroll container or not', async () => {
      const h = await listHarness();
      const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
      await h.handle.perform!((await observed(h, 'Row 5')).ref, swipe, operation());
      await h.handle.perform!((await observed(h, 'Continue')).ref, swipe, operation());
      expect(pans(h)).toEqual([
        { x: 195, y: 410, dx: 0, dy: -20, durationMs: 400 },
        { x: 195, y: 805, dx: 0, dy: -30, durationMs: 400 },
      ]);
    });

    it('reads the screen again for its containers when an action came after the last read', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'Continue')).ref, { kind: 'tap' }, operation());
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([{ x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('reads the screen again for its containers when the last read is more than half a second old', async () => {
      const h = await listHarness();
      const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
      const moved = {
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      };

      const root = await screenRootOf(h);
      h.fake.respond('capture.snapshot', () => moved);
      await sleep(500);
      await h.handle.perform!(root.ref, swipe, operation());
      expect(pans(h)).toEqual([LIST_DOWN]);

      h.fake.respond('capture.snapshot', () => LIST_SNAPSHOT);
      await screenRootOf(h);
      h.fake.respond('capture.snapshot', () => moved);
      await sleep(501);
      await h.handle.perform!(root.ref, swipe, operation());
      expect(pans(h)).toEqual([LIST_DOWN, { x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('swipes the visible scroll container under the centre, past a hidden one and one with no height', async () => {
      const h = await listHarness({
        ...LIST_SNAPSHOT,
        nodes: [
          ...LIST_SNAPSHOT.nodes,
          { ref: '@e10', index: 9, parentIndex: 1, depth: 2, type: 'ScrollView', visibleToUser: false, rect: { x: 0, y: 300, width: 390, height: 200 } },
          { ref: '@e11', index: 10, parentIndex: 1, depth: 2, type: 'ScrollView', rect: { x: 0, y: 422, width: 390, height: 0 } },
        ],
      });
      await h.handle.perform!((await screenRootOf(h)).ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([LIST_DOWN]);
    });

    it('swipes a native list that fills part of the screen, and brings its rows into view within it', async () => {
      const h = await listHarness({
        ...SETTINGS_SNAPSHOT,
        nodes: [
          { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
          { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'RecyclerView', rect: { x: 0, y: 300, width: 390, height: 300 } },
          { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'button', label: 'Row 8', rect: { x: 0, y: 580, width: 390, height: 40 } },
        ],
      });
      const root = await screenRootOf(h);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      await h.handle.perform!((await observed(h, 'Row 8')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([
        { x: 195, y: 525, dx: 0, dy: -150, durationMs: 400 },
        { x: 195, y: 525, dx: 0, dy: -150, durationMs: 800 },
      ]);
    });

    it('measures the screen after reading it again, so a rotated screen is swiped across its new size', async () => {
      const h = harness({ settle: false, transition: 0 });
      await openHandle(h);
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, operation());
      h.fake.respond('capture.snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        viewport: { width: 844, height: 390 },
        nodes: [{ ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 844, height: 390 } }],
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 422, y: 292.5, dx: 0, dy: -195, durationMs: 400 });
    });

    it('sends no drag of a split swipe when its budget does not have room for every drag', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      await expect(
        h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, { ...operation(), timeoutMs: 600 }),
      ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
      expect(pans(h)).toEqual([]);
    });

    it('reports a split swipe whose later drag no longer fits its budget as possibly committed, and reads the screen again after it', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      h.fake.respond('interactions.pan', () => sleep(700));
      await expect(
        h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, { ...operation(), timeoutMs: 1000 }),
      ).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
      expect(pans(h)).toHaveLength(1);

      h.fake.respond('interactions.pan', () => ({}));
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 });
    });

    it('does not drag a node inside its scroll container (a row flush with an edge included) or a node outside any container', async () => {
      const h = await listHarness();
      for (const name of ['Row 9', 'Row 5', 'Row 1', 'Row 12', 'Continue']) {
        await h.handle.perform!((await observed(h, name)).ref, { kind: 'scrollIntoView' }, operation());
      }
      expect(pans(h)).toEqual([]);
    });

    it("drags a node that reaches past its scroll container's edge to the middle", async () => {
      const h = await listHarness();
      await h.handle.perform!((await observed(h, 'Row 13')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([{ x: 195, y: 550, dx: 0, dy: -300, durationMs: 800 }]);
    });

    it('drags every part of a move longer than one drag', async () => {
      const h = await listHarness();
      await h.handle.perform!((await observed(h, 'Card')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([
        { x: 195, y: 550, dx: 0, dy: -225, durationMs: 800 },
        { x: 195, y: 550, dx: 0, dy: -225, durationMs: 800 },
      ]);
    });

    it('drags a row flush with an edge that has content hidden past it, since a row is clipped to the screen', async () => {
      const h = await listHarness(hiddenPast(false, true));
      for (const name of ['Row 12', 'Row 1']) {
        await h.handle.perform!((await observed(h, name)).ref, { kind: 'scrollIntoView' }, operation());
      }
      expect(pans(h)).toEqual([{ x: 195, y: 550, dx: 0, dy: -290, durationMs: 800 }]);
    });

    it('does not drag a node inside its scroll container far from the middle, even with content hidden past that edge', async () => {
      const h = await listHarness(hiddenPast(true, true));
      for (const name of ['Row 9', 'Row 5']) {
        await h.handle.perform!((await observed(h, name)).ref, { kind: 'scrollIntoView' }, operation());
      }
      expect(pans(h)).toEqual([]);
    });

    it('swipes the vertical scroll container under the screen centre on a vertical screen swipe, past a horizontal one', async () => {
      const h = await listHarness({
        ...LIST_SNAPSHOT,
        nodes: [
          ...LIST_SNAPSHOT.nodes,
          { ref: '@e10', index: 9, parentIndex: 1, depth: 2, type: 'HorizontalScrollView', rect: { x: 0, y: 360, width: 390, height: 120 } },
        ],
      });
      const root = await screenRootOf(h);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'left', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([LIST_DOWN, { x: 97.5, y: 420, dx: 195, dy: 0, durationMs: 400 }]);
    });

    it('sends no further drag of a split swipe once it is cancelled', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      const controller = new AbortController();
      h.fake.respond('interactions.pan', async () => {
        controller.abort();
        await sleep(10);
        return {};
      });
      await expect(
        h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, operation(controller.signal)),
      ).rejects.toMatchObject({ code: 'CANCELLED' });
      await sleep(50);
      expect(pans(h)).toHaveLength(1);
    });

    it('drags a node behind the soft keyboard into the part of its scroll container above the keyboard', async () => {
      const h = await listHarness({ ...LIST_SNAPSHOT, keyboard: { kind: 'visible', frame: { x: 0, y: 500, width: 390, height: 344 } } });
      await h.handle.perform!((await observed(h, 'Row 9')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([
        { x: 195, y: 400, dx: 0, dy: -185, durationMs: 800 },
        { x: 195, y: 400, dx: 0, dy: -185, durationMs: 800 },
      ]);
    });

    it('leaves a node where it is when the soft keyboard is up with unknown bounds', async () => {
      const h = await listHarness({ ...LIST_SNAPSHOT, keyboard: { kind: 'visibility-only', visible: true } });
      await h.handle.perform!((await observed(h, 'Row 13')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([]);
    });

    it('reads its scroll container from a full capture when snapshots keep interactive nodes only', async () => {
      const h = harness({ settle: false, transition: 0, snapshot: 'interactive' });
      const interactive = {
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.filter((node) => node.ref !== '@e2').map((node) => ({ ...node, parentIndex: node.index === 0 ? undefined : 0, depth: node.index === 0 ? 0 : 1 })),
      };
      h.fake.respond('capture.snapshot', (args) => ((args as { interactiveOnly?: boolean } | undefined)?.interactiveOnly === true ? interactive : LIST_SNAPSHOT));
      await openHandle(h);
      await h.handle.perform!((await observed(h, 'Row 13')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([{ x: 195, y: 550, dx: 0, dy: -300, durationMs: 800 }]);
    });

    it('reads the screen again for a screen swipe after an input that failed', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      h.fake.respond('interactions.press', () => {
        throw new Error('press failed');
      });
      await expect(h.handle.perform!((await observed(h, 'Continue')).ref, { kind: 'tap' }, operation())).rejects.toThrow();
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([{ x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('swipes above a soft keyboard that a keyboard check saw after the last read', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      h.fake.respond('capture.snapshot', () => ({ ...LIST_SNAPSHOT, keyboard: { kind: 'visible', frame: { x: 0, y: 500, width: 390, height: 344 } } }));
      expect(await h.surface.keyboardShown(operation().signal, h.surface.inputBudget('keyboard check', operation()))).toBe(true);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([{ x: 195, y: 400, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('reads the screen again for a screen swipe after waiting out a transition', async () => {
      const h = harness({ settle: false, transition: 120 });
      h.fake.respond('capture.snapshot', () => LIST_SNAPSHOT);
      await openHandle(h);
      const root = await screenRootOf(h);
      const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
      await h.handle.perform!(root.ref, swipe, test());
      await screenRootOf(h);
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.ref === '@e2' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, swipe, test());
      expect(pans(h)).toEqual([LIST_DOWN, { x: 195, y: 700, dx: 0, dy: -200, durationMs: 400 }]);
    });

    it('acts at once on a control that the screen showed right before a screen swipe', async () => {
      const h = harness({ settle: false, transition: 120 });
      h.fake.respond('capture.snapshot', () => LIST_SNAPSHOT);
      await openHandle(h);
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'Continue')).ref, { kind: 'tap' }, test());
      h.fake.respond('capture.snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: [...LIST_SNAPSHOT.nodes, { ref: '@e10', index: 9, parentIndex: 0, depth: 1, type: 'button', label: 'Done', rect: { x: 0, y: 40, width: 390, height: 40 } }],
      }));
      await sleep(150);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
      const done = await observed(h, 'Done');
      const startedAt = Date.now();
      await h.handle.perform!(done.ref, { kind: 'tap' }, test());
      expect(Date.now()).toBe(startedAt);
    });

    it('does not count a scrollIntoView that sends no drag as an action', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'Row 5')).ref, { kind: 'scrollIntoView' }, test());
      const reads = h.fake.methods().filter((method) => method === 'capture.snapshot').length;
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
      expect(h.fake.methods().filter((method) => method === 'capture.snapshot')).toHaveLength(reads);
      expect(pans(h)).toEqual([LIST_DOWN]);
    });
  });

  it('swipes a node inside the part of its box above the soft keyboard', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      viewport: { width: 390, height: 844 },
      keyboard: { kind: 'visible', frame: { x: 0, y: 583, width: 390, height: 261 } },
    }));
    const scroller = await observed(h, 'Scroller');

    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());

    expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 517.25, dx: 0, dy: -131.5, durationMs: 400 });
  });

  it.each([
    ['a keyboard that covers the whole node', { kind: 'visible', frame: { x: 0, y: 300, width: 390, height: 544 } }, /the soft keyboard covers node/],
    ['a keyboard that is up with no bounds', { kind: 'visibility-only', visible: true }, /keyboard is up and its bounds are unknown/],
  ])('refuses a node swipe with %s, and sends nothing', async (_name, keyboard, message) => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, keyboard }));
    const scroller = await observed(h, 'Scroller');

    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(message),
    });
    expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(0);
  });

  it('leaves a screen swipe and a ref tap on a capture without the window origin to agent-device', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ORIGIN_UNKNOWN_SNAPSHOT);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
    expect(h.fake.lastArgs('interactions.pan')).toMatchObject({ dx: 0, durationMs: 400 });
    await h.handle.perform!(about.ref, { kind: 'tap' }, operation());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e4' });
    expect(h.fake.methods()).not.toContain('interactions.swipe');
  });

  it('does not re-read a control after a gesture when the agent made it', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    const agent: EngineCall = { ...operation(), origin: 'agent' };
    const before = h.fake.methods().filter((m) => m === 'capture.snapshot').length;
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, agent);
    await h.handle.perform!(about.ref, { kind: 'tap' }, agent);
    expect(h.fake.methods().filter((m) => m === 'capture.snapshot')).toHaveLength(before);
  });

  it('treats every control as arriving after a launch, even one the previous screen also had', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await observed(h, 'About');
    await h.handle.openApp!({ restart: true }, test());
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
  });

  it('does not count a toggle already in the wanted state as an action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Airplane Mode')).ref, { kind: 'uncheck' }, test());
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(0);
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Save', rect: { x: 0, y: 600, width: 390, height: 44 } },
      ],
    }));
    await tapsAtOnce(h, await observed(h, 'Save'), { ref: '@e11' });
  });
});

describe('a covered target', () => {
  const test = (timeoutMs = 1_000): EngineCall => ({ ...operation(), origin: 'test', timeoutMs });

  const COVERED = {
    target_covered: {
      text: '@e4 is covered by another visible element and cannot be tapped safely',
      hint: 'Covered by Toolbar "Back Next". Dismiss or close that element, scroll the target clear of it, or inspect with snapshot/screenshot before retrying.',
    },
    tap_keyboard_occludes_target: {
      text: '@e4 is behind the visible keyboard and cannot be tapped safely',
      hint: "The visible keyboard covers this target, so the tap would land on a key instead of on it. End editing first: tap the app's own Done/Cancel/close control.",
    },
  } as const;

  type CoverReason = keyof typeof COVERED;

  function covered(reason: CoverReason = 'target_covered', dispatched: 'no' | 'unknown' = 'no'): AppError {
    const { text, hint } = COVERED[reason];
    return new AppError('COMMAND_FAILED', text, { reason, hint, dispatched });
  }

  function coveredFor(h: Harness, method: string, refusals: number, refusal: () => AppError = covered, snapshot: object = SETTINGS_SNAPSHOT): void {
    let generation = 0;
    h.fake.respond('capture.snapshot', () => {
      generation += 1;
      return { ...snapshot, refsGeneration: generation };
    });
    let refused = 0;
    h.fake.respond(method, () => {
      if (refused >= refusals) return {};
      refused += 1;
      throw refusal();
    });
  }

  const ABOUT = testIdQuery('ABOUT');
  const SEARCH: LocatorExpression = { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Search', exact: true } } };

  async function located(h: Harness, expression: LocatorExpression): Promise<SemanticNode> {
    const [node] = await h.handle.locate!(expression, operation());
    if (node === undefined) throw new Error('the locator matched nothing');
    return node;
  }

  beforeEach(autoAdvanceTimers);

  it('taps a covered control once the cover is gone, each try on a fresh capture', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', 2, covered, ANDROID_ID_SNAPSHOT);
    const greet = await located(h, testIdQuery('greet'));
    const before = h.fake.calls.length;

    await h.handle.perform!(greet.ref, { kind: 'tap' }, test());

    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.press', { ref: formatPinnedRef('@e4', 1) }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.press', { ref: formatPinnedRef('@e4', 2) }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.press', { ref: formatPinnedRef('@e4', 3) }],
    ]);
  });

  it.each(Object.keys(COVERED) as CoverReason[])('fails a tap that stays %s with NOT_ACTIONABLE and the hint once its budget runs out', async (reason) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity, () => covered(reason));
    const about = await located(h, ABOUT);
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
      message: `perform tap failed: ${COVERED[reason].text} Hint: ${COVERED[reason].hint}`,
    });

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(1_000);
    expect(h.fake.methods().filter((method) => method === 'interactions.press').length).toBeGreaterThan(1);
  });

  it('fails with the cover when the budget runs out during a retry\'s capture', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity);
    const about = await located(h, ABOUT);
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
    h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 3_000)));
    const before = h.fake.calls.length;

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining(COVERED.target_covered.hint),
    });

    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'capture.snapshot']);
  });

  it('fails with the cover, without tapping again, when the time left after a retry\'s capture cannot fit another tap', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const about = await located(h, ABOUT);
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
    h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 400)));
    h.fake.respond('interactions.press', () => new Promise((_resolve, reject) => setTimeout(() => reject(covered()), 300)));
    const before = h.fake.calls.length;

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform tap failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'capture.snapshot']);
  });

  it('names the cover in the error when a retried tap goes out and the timeout cuts it', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const about = await located(h, ABOUT);
    let presses = 0;
    h.fake.respond('interactions.press', () => {
      presses += 1;
      return new Promise((_resolve, reject) => setTimeout(() => reject(covered()), presses < 4 ? 100 : 600));
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its 1000ms budget', { retryable: false })), 1_000);

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), signal: controller.signal })).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      message: `tap timed out before the device answered; its input may have been dispatched. Earlier tries were refused: perform tap failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(presses).toBe(4);
  });

  it('keeps retrying a covered tap through a slow capture that cannot read the app', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', 1, covered, ANDROID_ID_SNAPSHOT);
    const greet = await located(h, testIdQuery('greet'));
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      if (captures > 1) return ANDROID_ID_SNAPSHOT;
      const unreadable = new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', {
        androidSnapshotHelperFailureReason: 'content-poor-app-window',
      });
      return new Promise((_resolve, reject) => setTimeout(() => reject(unreadable), 375));
    });
    const before = h.fake.calls.length;

    await h.handle.perform!(greet.ref, { kind: 'tap' }, test());

    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'capture.snapshot', 'capture.snapshot', 'interactions.press']);
  });

  it('keeps retrying a covered tap through an incomplete Android capture', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', 1, covered, ANDROID_ID_SNAPSHOT);
    const greet = await located(h, testIdQuery('greet'));
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      if (captures > 1) return ANDROID_ID_SNAPSHOT;
      throw new AppError('COMMAND_FAILED', 'Android accessibility capture remained incomplete after 500 ms', {
        errorType: 'com.callstack.agentdevice.snapshothelper.AccessibilityCaptureStabilizer$IncompleteCaptureException',
      });
    });
    const before = h.fake.calls.length;

    await h.handle.perform!(greet.ref, { kind: 'tap' }, test());

    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'capture.snapshot', 'capture.snapshot', 'interactions.press']);
  });

  it('keeps the send time of a refused tap across an unreadable capture and fails with the cover when the next capture leaves too little time', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ANDROID_ID_SNAPSHOT);
    const greet = await located(h, testIdQuery('greet'));
    const unreadable = new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', {
      androidSnapshotHelperFailureReason: 'content-poor-app-window',
    });
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
      if (captures > 1) return new Promise((resolve) => setTimeout(() => resolve(ANDROID_ID_SNAPSHOT), 300));
      return new Promise((_resolve, reject) => setTimeout(() => reject(unreadable), 50));
    });
    h.fake.respond('interactions.press', () => new Promise((_resolve, reject) => setTimeout(() => reject(covered()), 300)));
    const before = h.fake.calls.length;

    await expect(h.handle.perform!(greet.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform tap failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'capture.snapshot', 'capture.snapshot']);
  });

  it('names the cover when a retried check goes out and no read after it can show the switch', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const airplane = await located(h, { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Airplane Mode', exact: true } } });
    let presses = 0;
    h.fake.respond('interactions.press', () => {
      presses += 1;
      if (presses === 1) throw covered();
      return {};
    });
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      if (captures === 1) return SETTINGS_SNAPSHOT;
      throw new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', {
        androidSnapshotHelperFailureReason: 'content-poor-app-window',
      });
    });

    await expect(h.handle.perform!(airplane.ref, { kind: 'check' }, test())).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      message: expect.stringMatching(/^check tapped node n\d+ but no read after the tap showed its checked state; the tap may have changed it\. Earlier tries were refused: perform check failed: @e4 is covered by another visible element/),
    });

    expect(presses).toBe(2);
  });

  it('stops retrying a covered tap when another try as slow as the last cannot fit its budget', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity);
    const about = await located(h, ABOUT);
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
    h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 400)));
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform tap failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(2);
  });

  it('retries a covered tap right after another action when the first try spent its time waiting for the screen to settle', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.filter((node) => node.label !== 'About') }));
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    coveredFor(h, 'interactions.press', 1);
    const about = await located(h, ABOUT);
    const startedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(500);
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([
      { ref: '@e3' },
      { ref: formatPinnedRef('@e4', 2) },
      { ref: formatPinnedRef('@e4', 3) },
    ]);
  });

  it('fails a paced digit fill that stays covered with the cover, not the pace the budget cannot fit', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.fill', Infinity);
    const search = await located(h, SEARCH);

    await expect(h.handle.perform!(search.ref, { kind: 'fill', value: '0123456789', sensitive: false }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform fill failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(h.fake.methods().filter((method) => method === 'interactions.fill').length).toBeGreaterThan(1);
  });

  it('fails a covered paced digit fill with the cover when the retry\'s capture leaves too little time for the pace', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.fill', Infinity);
    const search = await located(h, SEARCH);
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
      return captures === 1 ? SETTINGS_SNAPSHOT : new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 300));
    });
    const before = h.fake.calls.length;

    await expect(h.handle.perform!(search.ref, { kind: 'fill', value: '0123456789', sensitive: false }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform fill failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['capture.snapshot', 'interactions.fill', 'capture.snapshot']);
  });

  it('retries a covered fill right after another action when the first try spent its time waiting for the screen to settle', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.filter((node) => node.label !== 'Search') }));
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    coveredFor(h, 'interactions.fill', 1);
    const search = await located(h, SEARCH);
    const startedAt = Date.now();

    await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(500);
    expect(h.fake.methods().filter((method) => method === 'interactions.fill')).toHaveLength(2);
  });

  it('retries a covered tap after a swipe when the first try spent its time waiting for the control to stop moving', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    await h.handle.perform!((await screenRootOf(h)).ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    coveredFor(h, 'interactions.press', 1);
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      const y = Math.min(120 + captures * 10, 180);
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.label === 'About' ? { ...node, rect: { ...node.rect, y } } : node)) };
    });
    const about = await located(h, ABOUT);
    const startedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(500);
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(2);
  });

  it('fills a covered field once the cover is gone', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.fill', 1);
    const search = await located(h, SEARCH);
    const before = h.fake.calls.length;

    await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());

    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.fill', { ref: formatPinnedRef('@e7', 2), text: 'blue' }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.fill', { ref: formatPinnedRef('@e7', 3), text: 'blue' }],
    ]);
  });

  it('does not count a covered toggle that reached the wanted state while it waited as an action', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    await sleep(600);
    coveredFor(h, 'interactions.press', 1);
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      const withoutSearch = SETTINGS_NODES.filter((node) => node.label !== 'Search');
      const turnedOn = withoutSearch.map((node) => (node.label === 'Airplane Mode' ? { ...node, value: '1' } : node));
      const nodes = [withoutSearch, turnedOn][captures - 1] ?? SETTINGS_NODES;
      return { ...SETTINGS_SNAPSHOT, refsGeneration: captures, nodes };
    });
    const toggle = await located(h, { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Airplane Mode', exact: true } } });
    await h.handle.perform!(toggle.ref, { kind: 'check' }, test());
    const search = await observed(h, 'Search');
    const startedAt = Date.now();

    await h.handle.perform!(search.ref, { kind: 'tap' }, test());

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(2);
  });

  it.each([
    ['check', 'Airplane Mode', { value: '0' }, { value: '1' }],
    ['uncheck', 'Airplane Mode', { value: '1' }, { value: '0' }],
    ['focus', 'Search', { focused: false }, { focused: true }],
  ] as const)('does not %s again when the retry\'s capture shows the requested state with too little time left for another press', async (kind, label, from, to) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const screen = (change: typeof from | typeof to) => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.label === label ? { ...node, ...change } : node)) });
    h.fake.respond('capture.snapshot', () => screen(from));
    const control = await located(h, { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: label, exact: true } } });
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
    h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(screen(to)), 400)));
    h.fake.respond('interactions.press', () => new Promise((_resolve, reject) => setTimeout(() => reject(covered()), 300)));

    await h.handle.perform!(control.ref, { kind }, test());

    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('does not tap again after a covered refusal that may have sent input', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity, () => covered('target_covered', 'unknown'));
    const about = await located(h, ABOUT);

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('fails the agent\'s own tap on a covered control its locator found at once', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity);
    const about = await located(h, ABOUT);
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), origin: 'agent' })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform tap failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('fails a long press that stays covered with the cover, not the hold the budget cannot fit', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.longPress', Infinity);
    const about = await located(h, ABOUT);

    await expect(h.handle.perform!(about.ref, { kind: 'longPress', durationMs: 500 }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform longPress failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(h.fake.methods().filter((method) => method === 'interactions.longPress').length).toBeGreaterThan(1);
  });

  it('fails a covered long press with the cover when the time left after the retry\'s capture cannot fit both the hold and the refused send', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const about = await located(h, ABOUT);
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
    h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 100)));
    h.fake.respond('interactions.longPress', () => new Promise((_resolve, reject) => setTimeout(() => reject(covered()), 200)));
    const before = h.fake.calls.length;

    await expect(h.handle.perform!(about.ref, { kind: 'longPress', durationMs: 500 }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform longPress failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.longPress', 'capture.snapshot']);
  });

  it('acts at once after a retried tap on a control the screen showed right before the tap landed', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    await sleep(600);
    coveredFor(h, 'interactions.press', 1);
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      return { ...SETTINGS_SNAPSHOT, refsGeneration: captures, nodes: captures === 1 ? SETTINGS_NODES.filter((node) => node.label !== 'Search') : SETTINGS_NODES };
    });
    await h.handle.perform!((await located(h, ABOUT)).ref, { kind: 'tap' }, test());
    const search = await observed(h, 'Search');
    const startedAt = Date.now();

    await h.handle.perform!(search.ref, { kind: 'tap' }, test());

    expect(Date.now()).toBe(startedAt);
  });

  it('sends the key after a retried focus tap went out, even when the tap took the time a covered retry keeps for its first send', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const search = await located(h, SEARCH);
    let presses = 0;
    h.fake.respond('interactions.press', () => {
      presses += 1;
      // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow focus tap, driven by the fake timers
      if (presses > 1) return new Promise((resolve) => setTimeout(() => resolve({}), 350));
      return new Promise((_resolve, reject) => setTimeout(() => reject(covered()), 300));
    });

    await h.handle.perform!(search.ref, { kind: 'press', key: 'a' }, test());

    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(2);
    expect(h.fake.methods().filter((method) => method === 'interactions.type')).toHaveLength(1);
  });

  it('does not press a key into a covered field that stopped taking text while it waited, when the locator resolves it again', async () => {
    const h = harness({ transition: 0 });
    const note: RawNode = { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'other', label: 'Note', identifier: 'note', value: 'draft', rect: { x: 0, y: 600, width: 390, height: 44 } };
    const emptied: RawNode = { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'other', label: 'Note', identifier: 'note', rect: { x: 0, y: 600, width: 390, height: 44 } };
    let pressed = false;
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...SETTINGS_NODES.map((node) => (node.label === 'Search' ? { ...node, focused: true } : node)), pressed ? emptied : note],
    }));
    h.fake.respond('interactions.press', () => {
      pressed = true;
      throw covered();
    });
    await using context = await launch(h.engine, { app: { bundleId: 'Settings' } });
    await context.app.open();

    await expect(context.screen.getByTestId('note').press('x')).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('stopped taking keys while it waited for its cover to go, so the key would reach whichever field has focus; nothing was sent'),
    });

    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
    expect(h.fake.methods()).not.toContain('interactions.type');
  });

  it('does not press a key into a covered editable Android combobox that became a picker while it waited', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    const city: RawNode = { ref: '@e3', index: 2, parentIndex: 0, depth: 1, type: 'android.widget.Spinner', identifier: `${ANDROID_APP_PACKAGE}:id/city`, label: 'City', editable: true, rect: { x: 0, y: 300, width: 390, height: 44 } };
    let pressed = false;
    h.fake.respond('capture.snapshot', () => ({
      ...ANDROID_ID_SNAPSHOT,
      nodes: [
        ANDROID_ID_NODES[0]!,
        { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', identifier: `${ANDROID_APP_PACKAGE}:id/name`, label: 'Name', focused: true, rect: { x: 0, y: 200, width: 390, height: 44 } },
        pressed ? { ...city, editable: false } : city,
      ],
    }));
    h.fake.respond('interactions.press', () => {
      pressed = true;
      throw covered();
    });
    await using context = await launch(h.engine, { app: { bundleId: ANDROID_APP_PACKAGE } });
    await context.app.open();

    await expect(context.screen.getByTestId('city').press('x')).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('stopped taking keys while it waited for its cover to go, so the key would reach whichever field has focus; nothing was sent'),
    });

    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
    expect(h.fake.methods()).not.toContain('interactions.type');
  });

  it('fails a tap on a control with no known window origin at once', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const refusal = new AppError('COMMAND_FAILED', 'Ref @e4 has no established screen-coordinate origin', { reason: 'window-origin-unknown', dispatched: 'no' });
    coveredFor(h, 'interactions.press', Infinity, () => refusal);
    const about = await located(h, ABOUT);
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('reports a covered tap cancelled during its pause as CANCELLED', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity);
    const about = await located(h, ABOUT);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });

    expect(Date.now() - startedAt).toBe(50);
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('keeps a covered tap in flight through its pauses until its last try ends', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity);
    const about = await located(h, ABOUT);
    let settledAt: number | undefined;
    const ended = h.handle.perform!(about.ref, { kind: 'tap' }, test()).catch(() => Date.now());
    await sleep(50);
    h.surface.whenSettled(() => {
      settledAt = Date.now();
    });

    const endedAt = await ended;
    await sleep(0);

    expect(settledAt).toBe(endedAt);
  });

  it('fails with the cover when the call times out during the pause before a retry', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity);
    const about = await located(h, ABOUT);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its 1000ms budget', { retryable: false })), 50);
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), signal: controller.signal })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform tap failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(Date.now() - startedAt).toBe(50);
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  const ROWS: readonly RawNode[] = [
    { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
    { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'cell', label: 'Row A', identifier: 'row-a', rect: { x: 0, y: 100, width: 390, height: 60 } },
    { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'button', label: 'Delete', rect: { x: 300, y: 110, width: 80, height: 40 } },
    { ref: '@e4', index: 3, parentIndex: 0, depth: 1, type: 'cell', label: 'Row B', identifier: 'row-b', rect: { x: 0, y: 200, width: 390, height: 60 } },
    { ref: '@e5', index: 4, parentIndex: 3, depth: 2, type: 'button', label: 'Delete', rect: { x: 300, y: 210, width: 80, height: 40 } },
  ];
  const deleteIn = (row: string): LocatorExpression => ({
    kind: 'query',
    scope: testIdQuery(row),
    query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Delete', exact: true } },
  });

  it('does not tap a look-alike in another row when the covered row goes away', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', 1);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: ROWS }));
    const [rowA] = await h.handle.locate!(deleteIn('row-a'), operation());
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: ROWS.filter((node) => node.ref !== '@e2' && node.ref !== '@e3') }));

    await expect(h.handle.perform!(rowA!.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
      message: expect.stringMatching(/^node \S+ changed while the action waited for its cover to go; re-resolve$/),
    });

    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([{ ref: '@e3' }]);
  });

  it('taps a covered control once the keyboard over it goes', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', 1, () => covered('tap_keyboard_occludes_target'));
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      const keyboard = captures === 1 ? { kind: 'visible', frame: { x: 0, y: 100, width: 390, height: 744 } } : { kind: 'absent' };
      return { ...SETTINGS_SNAPSHOT, refsGeneration: captures, keyboard };
    });
    const about = await located(h, ABOUT);

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([
      { ref: formatPinnedRef('@e4', 1) },
      { ref: formatPinnedRef('@e4', 2) },
    ]);
  });

  it.each([
    ['secure', { password: true }],
    ['disabled', { enabled: false }],
  ] as const)('does not fill a covered field that became %s while it waited', async (_change, raw) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.fill', Infinity);
    const search = await located(h, SEARCH);
    let captures = 0;
    h.fake.respond('capture.snapshot', () => {
      captures += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (captures > 1 && node.label === 'Search' ? { ...node, ...raw } : node)) };
    });

    await expect(h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods().filter((method) => method === 'interactions.fill')).toHaveLength(1);
  });

  it('does not press a key into a covered field that became a button with the same test id', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const field: RawNode = { ref: '@e7', index: 7, parentIndex: 0, depth: 1, type: 'text-field', label: 'Search', identifier: 'search', rect: { x: 0, y: 220, width: 390, height: 44 } };
    const nodes = (target: RawNode): RawNode[] => SETTINGS_NODES.map((node) => (node.ref === '@e7' ? target : node));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: nodes(field) }));
    const search = await located(h, testIdQuery('search'));
    coveredFor(h, 'interactions.press', Infinity);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: nodes({ ...field, type: 'button' }) }));

    await expect(h.handle.perform!(search.ref, { kind: 'press', key: 'Enter' }, test())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });

    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
    expect(h.fake.methods()).not.toContain('command.keyboard');
  });

  it('does not tap a covered button again after its test id moved to a switch', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity);
    const back = await located(h, testIdQuery('BackButton'));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.identifier === 'BackButton' ? { ...node, type: 'switch', value: '0' } : node)) }));

    await expect(h.handle.perform!(back.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('fails a covered node from an observation at once, as a step replayed from the cache', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `perform tap failed: ${COVERED.target_covered.text} Hint: ${COVERED.target_covered.hint}`,
    });

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('taps the located row again once its cover is gone, with the look-alike row still there', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', 1);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: ROWS }));
    const rowA = await located(h, deleteIn('row-a'));

    await h.handle.perform!(rowA.ref, { kind: 'tap' }, test());

    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([{ ref: '@e3' }, { ref: '@e3' }]);
  });

  it.each([
    ['first', '@e3'],
    [1, '@e5'],
  ] as const)('taps the %s of several look-alikes again once its cover is gone', async (position, ref) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', 1);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: ROWS }));
    const deletes: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Delete', exact: true } } };
    const button = await located(h, { kind: 'index', source: deletes, index: position });

    await h.handle.perform!(button.ref, { kind: 'tap' }, test());

    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([{ ref }, { ref }]);
  });

  it('fails a covered tap as stale when its locator matches more than one node after the cover', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.press', Infinity);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: ROWS.filter((node) => node.ref !== '@e5') }));
    const button = await located(h, { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Delete', exact: true } } });
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: ROWS }));

    await expect(h.handle.perform!(button.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('reports a covered drag whose drop target went away as stale', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.drag', Infinity);
    const about = await located(h, ABOUT);
    const back = await located(h, testIdQuery('BackButton'));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.filter((node) => node.ref !== '@e3') }));

    await expect(h.handle.perform!(about.ref, { kind: 'dragTo', target: back.ref }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods().filter((method) => method === 'interactions.drag')).toHaveLength(1);
  });

  it('drags again to the drop target where the retry\'s capture shows it', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.drag', 1);
    const about = await located(h, ABOUT);
    const back = await located(h, testIdQuery('BackButton'));
    const moved = SETTINGS_NODES.map((node) => (node.label === 'Back' ? { ...node, ref: '@e33', rect: { x: 0, y: 600, width: 390, height: 44 } } : node));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, refsGeneration: 9, nodes: moved }));

    await h.handle.perform!(about.ref, { kind: 'dragTo', target: back.ref }, test());

    expect(h.fake.calls.filter((call) => call.method === 'interactions.drag').map((call) => call.args)).toEqual([
      { source: formatPinnedRef('@e4', 2), destination: formatPinnedRef('@e3', 2) },
      { source: formatPinnedRef('@e4', 9), destination: formatPinnedRef('@e33', 9) },
    ]);
  });

  it('does not drag again to a drop target from an observation', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'interactions.drag', 1);
    const about = await located(h, ABOUT);
    const back = await observed(h, 'Back');

    await expect(h.handle.perform!(about.ref, { kind: 'dragTo', target: back.ref }, test())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });

    expect(h.fake.methods().filter((method) => method === 'interactions.drag')).toHaveLength(1);
  });

});
