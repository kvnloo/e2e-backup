import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launch } from '@e2e-dev/core';
import { EngineError, type EngineCall, type LocatorExpression, type SemanticNode } from '@e2e-dev/core/engine';
import { ANDROID_APP_PACKAGE, ANDROID_ID_NODES, ANDROID_ID_SNAPSHOT, SETTINGS_NODES, SETTINGS_SNAPSHOT, type NodeFixture } from '../helpers/screens.ts';
import type { Rect } from '../../src/wire.ts';
import { Refusal, unreadable } from '../helpers/fake-driver.ts';
import { contextOn, harness, keyboardOn, openHandle, operation, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, observed, screenRootOf, sleep, testIdQuery, walk } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

function golden(platform: 'ios' | 'android', scenario: string): unknown {
  return JSON.parse(readFileSync(path.join(import.meta.dirname, '../fixtures/snapshots', platform, `${scenario}.json`), 'utf8'));
}

describe('input freshness', () => {
  beforeEach(autoAdvanceTimers);

  function form(y = 237, changes: Partial<NodeFixture> = {}) {
    const field: NodeFixture = {
      depth: 1, role: 'secure-text-field',
      label: 'Account', identifier: 'account', rect: { x: 40, y, width: 322, height: 49 }, ...changes,
    };
    return {
      ...SETTINGS_SNAPSHOT,
      nodes: [
        SETTINGS_NODES[0]!, field,
        { depth: 1, role: 'text-field', label: 'Username', identifier: 'username', rect: { x: 40, y: 218, width: 322, height: 49 } },
      ],
    };
  }

  it.each(['test', 'agent'] as const)('acts on a sliding input with one capture, where the newest read shows it, for %s', async (origin) => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('snapshot', () => form(2000));
    const sliding = await observed(h, 'Account');
    const captures = h.fake.of('snapshot').length;
    h.fake.respond('snapshot', () => form(126, { focused: true }));
    const startedAt = Date.now();
    await h.handle.perform!(sliding.ref, { kind: 'fill', value: 'example', sensitive: true }, { ...operation(), origin });
    expect(h.fake.lastArgs('fill')).toMatchObject({ point: { x: 201, y: 150.5 }, text: 'example', sensitive: true });
    expect(h.fake.of('snapshot')).toHaveLength(captures + 1);
    expect(h.fake.lastArgs('snapshot')).toEqual({ interactiveOnly: false });
    expect(h.fake.methods()).not.toContain('screenshot');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(origin === 'test' ? 500 : 0);
  });

  it('rejects an originally non-input target before waiting or capturing', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('snapshot', () => form(237, { role: 'button' }));
    const button = await observed(h, 'Account');
    const captures = h.fake.of('snapshot').length;
    const startedAt = Date.now();
    await expect(h.handle.perform!(button.ref, { kind: 'fill', value: 'example', sensitive: false }, { ...operation(), origin: 'test' }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
    expect(Date.now()).toBe(startedAt);
    expect(h.fake.of('snapshot')).toHaveLength(captures);
    expect(h.fake.methods()).not.toContain('fill');
  });

  const unclassified = (field: Partial<NodeFixture>, inside?: NodeFixture) => {
    const snapshot = form(237, { role: 'Other', ...field });
    return inside === undefined ? snapshot : { ...snapshot, nodes: snapshot.nodes.toSpliced(2, 0, inside) };
  };
  const child = (role: string, label: string): NodeFixture =>
    ({ depth: 2, role, label, rect: { x: 52, y: 252, width: 101, height: 18 } });

  it.each([
    ['empty, over its placeholder', () => unclassified({}, child('StaticText', 'Ada Lovelace'))],
    ['filled', () => unclassified({ value: 'Grace' })],
  ])('acts on an unclassified iOS field, %s', async (_name, snapshot) => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('snapshot', snapshot);
    const field = await observed(h, 'Account');
    await h.handle.perform!(field.ref, { kind: 'fill', value: 'example', sensitive: false }, { ...operation(), origin: 'test' });
    expect(h.fake.lastArgs('fill')).toMatchObject({ target: { identifier: 'account' }, text: 'example' });
  });

  it.each([
    ['childless and valueless, like a React Native Pressable', () => unclassified({})],
    ['holding a control', () => unclassified({}, child('Button', 'Clear'))],
  ])('rejects an unclassified iOS element %s', async (_name, snapshot) => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('snapshot', snapshot);
    const element = await observed(h, 'Account');
    await expect(h.handle.perform!(element.ref, { kind: 'clear' }, { ...operation(), origin: 'test' }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
    expect(h.fake.methods()).not.toContain('fill');
  });

  it.each([
    ['before typing', 'agent', 0, false, 0],
    ['while a cover kept the fill from landing', 'test', 1, false, 1],
    ['while it waited for the screen to stop moving after a swipe and a cover kept the fill from landing', 'test', 2, true, 3],
  ] as const)('rejects an unclassified iOS element that gained a control %s', async (_when, origin, coveredReads, swiped, hiddenFor) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('snapshot', () => unclassified({}, child('StaticText', 'Loading')));
    if (swiped) await h.handle.perform!((await screenRootOf(h)).ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...operation(), origin: 'test' });
    const [element] = await h.handle.locate!(testIdQuery('account'), operation());
    if (element === undefined) throw new Error('the locator matched nothing');
    let reads = 0;
    h.fake.respond('snapshot', () => {
      reads += 1;
      const isCovered = reads <= coveredReads;
      return unclassified({ hittable: !isCovered }, { ...child(reads > hiddenFor ? 'Button' : 'StaticText', 'Loading'), hittable: !isCovered });
    });
    await expect(h.handle.perform!(element.ref, { kind: 'fill', value: 'example', sensitive: false }, { ...operation(), origin }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
    expect(h.fake.methods()).not.toContain('fill');
  });

  it.each(['test', 'agent'] as const)('paces digits in one targeted iOS fill for a %s', async (origin) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const field = { role: 'text-field', value: '(555) 123-4567' };
    h.fake.respond('snapshot', () => form(237, field));
    const old = await observed(h, 'Account');
    h.fake.respond('snapshot', () => form(300, field));
    const before = h.fake.calls.length;
    await h.handle.perform!(old.ref, { kind: 'fill', value: '9998887777', sensitive: false }, { ...operation(), origin });
    expect(h.fake.methods(before)).toEqual(['snapshot', 'fill', ...(origin === 'agent' ? ['settle'] : [])]);
    expect(h.fake.lastArgs('fill')).toMatchObject({ point: { x: 201, y: 324.5 }, text: '9998887777', keyDelayMs: 80 });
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
    expect(h.fake.lastArgs('fill')).not.toHaveProperty('keyDelayMs');
    expect(h.fake.lastArgs('fill')).toMatchObject({ target: { label: name }, text: value });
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
    expect(h.fake.methods()).not.toContain('fill');
  });

  it('refreshes an unchanged input even when the transition shortcut skips the wait', async () => {
    const h = harness();
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, { ...operation(), origin: 'test' });
    await sleep(100);
    const search = await observed(h, 'Search');
    const captures = h.fake.of('snapshot').length;
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.label === 'Search' ? { ...node, value: 'wifi 2' } : node) }));
    const startedAt = Date.now();
    await h.handle.perform!(search.ref, { kind: 'clear' }, { ...operation(), origin: 'test' });
    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('fill')).toMatchObject({ target: { label: 'Search' }, text: '' });
    expect(h.fake.of('snapshot')).toHaveLength(captures + 1);
  });

  it.each([
    ['missing', () => ({ ...form(), nodes: [SETTINGS_NODES[0]!] })],
    ['different identifier', () => form(237, { identifier: 'other' })],
    ['truncated', () => ({ ...form(), truncated: true })],
    ['non-editable', () => form(237, { role: 'button' })],
    ['no longer secure', () => form(237, { role: 'text-field' })],
    ['disabled', () => form(237, { enabled: false })],
    ['hidden', () => form(237, { invisible: true })],
  ] as const)('rejects a %s target without dispatching or exposing the value', async (_name, snapshot) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('snapshot', snapshot);
    const failure = h.handle.perform!(old.ref, { kind: 'fill', value: 'not-for-diagnostics', sensitive: true }, operation());
    await expect(failure).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    await expect(failure).rejects.not.toThrow('not-for-diagnostics');
    expect(h.fake.methods()).not.toContain('fill');
  });

  it('fills the identical OTP input nearest the observed one', async () => {
    const h = harness();
    await openHandle(h);
    const digits = (shift: number) => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        SETTINGS_NODES[0]!,
        ...[100, 200].map((y) => ({ depth: 1, role: 'text-field', label: 'Digit', rect: { x: 40, y: y + shift, width: 49, height: 49 } })),
      ],
    });
    h.fake.respond('snapshot', () => digits(0));
    const snapshot = await h.handle.observe!({}, operation());
    const target = [...walk(snapshot.root)].filter((node) => node.name === 'Digit')[1]!;
    h.fake.respond('snapshot', () => digits(10));
    await h.handle.perform!(target.ref, { kind: 'fill', value: '7', sensitive: false }, { ...operation(), origin: 'test' });
    expect(h.fake.lastArgs('fill')).toMatchObject({ point: { x: 64.5, y: 234.5 }, text: '7' });
  });

  it('does not send input if the preflight consumed the input budget', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('snapshot', () => form());
    const old = await observed(h, 'Account');
    h.fake.respond('snapshot', async () => { await sleep(600); return form(); });
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, { ...operation(), timeoutMs: 500 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods()).not.toContain('fill');
  });

  it('does not capture or send a fill after its transition wait is cancelled', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const search = await observed(h, 'Search');
    const captures = h.fake.of('snapshot').length;
    const controller = new AbortController();
    const pending = h.handle.perform!(search.ref, { kind: 'fill', value: 'example', sensitive: false }, { ...operation(controller.signal), origin: 'test' });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.of('snapshot')).toHaveLength(captures);
    expect(h.fake.methods()).not.toContain('fill');
  });

  it('does not dispatch when aborted during the preflight capture', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('snapshot', () => form());
    const old = await observed(h, 'Account');
    const controller = new AbortController();
    h.fake.respond('snapshot', async () => { controller.abort(); return form(); });
    await expect(h.handle.perform!(old.ref, { kind: 'clear' }, operation(controller.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('fill');
  });
});

describe('deterministic actions', () => {
  const test = (): EngineCall => ({ ...operation(), origin: 'test' });

  beforeEach(autoAdvanceTimers);

  function composer(focused: boolean) {
    return {
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map(node => node.label === 'Search' ? { ...node, identifier: 'composer', focused } : node),
    };
  }

  it('keeps the iOS caret on refocus but still taps and switches fields without a second wait', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const form = composer(true);
    h.fake.respond('snapshot', () => ({
      ...form,
      nodes: [...form.nodes, { role: 'text-field', label: 'Subject', rect: { x: 20, y: 185, width: 180, height: 30 } }],
    }));
    await vi.advanceTimersByTimeAsync(120);
    const [field] = await h.handle.locate!(testIdQuery('composer'), test());
    await h.handle.perform!(field!.ref, { kind: 'focus' }, test());
    await h.handle.perform!(field!.ref, { kind: 'focus' }, test());
    expect(h.fake.methods()).not.toContain('tap');
    await h.handle.perform!(field!.ref, { kind: 'tap' }, test());
    expect(h.fake.tapped().at(-1)).toBe('Search');
    await sleep(100);

    const subject = await observed(h, 'Subject');
    const start = Date.now();
    await h.handle.perform!(subject.ref, { kind: 'focus' }, test());
    expect(h.fake.tapped().at(-1)).toBe('Subject');
    expect(Date.now() - start).toBe(0);
  });

  it('preserves focus acquired after tapping a placeholder even if the first read is slow', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    h.fake.respond('snapshot', () => composer(false));
    const placeholder = await observed(h, 'About');
    await h.handle.perform!(placeholder.ref, { kind: 'tap' }, test());
    h.fake.respond('snapshot', async () => { await sleep(150); return composer(false); });
    const field = await observed(h, 'Search');
    h.fake.respond('snapshot', () => composer(true));
    await expect(h.handle.perform!(field.ref, { kind: 'focus' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    const current = await observed(h, 'Search');
    await h.handle.perform!(current.ref, { kind: 'focus' }, test());
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it('refocuses an unmoved field that lost focus while the previous action settled', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    h.fake.respond('snapshot', () => composer(true));
    const other = await observed(h, 'About');
    await h.handle.perform!(other.ref, { kind: 'tap' }, test());
    const field = await observed(h, 'Search');
    h.fake.respond('snapshot', () => composer(false));
    await expect(h.handle.perform!(field.ref, { kind: 'focus' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    const current = await observed(h, 'Search');
    await h.handle.perform!(current.ref, { kind: 'focus' }, test());
    expect(h.fake.tapped().at(-1)).toBe('Search');
  });

  it('lets the scoped locator find a second row when another identical field moves into its place', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const row = (index: number, y: number): NodeFixture[] => {
      const rect = { x: 40, y, width: 160, height: 40 };
      return [
        { role: 'cell', identifier: `row-${index}`, depth: 1, rect },
        { role: 'text-field', label: 'Quantity', depth: 2, rect, focused: index === 9 },
      ];
    };
    let offset = 0;
    h.fake.respond('snapshot', () => ({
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
    expect(h.fake.methods().filter(method => method === 'tap')).toHaveLength(1);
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
      h.fake.of('snapshot').length,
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
    h.fake.respond('swipe', () => { throw new Error('scroll failed'); });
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
    expect(h.fake.methods().slice(-2)).toEqual(['swipe', 'settle']);
    expect(h.fake.lastArgs('settle')).toMatchObject({ quietMs: 150 });
  });

  it.each([
    ['tap', { kind: 'tap' }, 'tap'],
    ['doubleTap', { kind: 'doubleTap' }, 'multiTap'],
    ['swipeTo', { kind: 'swipeTo', target: { x: 10, y: 300 } }, 'swipe'],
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
    expect(h.fake.calls.filter((call) => call.method === method)).toHaveLength(method === 'tap' ? 2 : 1);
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
    expect(h.fake.calls.filter((call) => call.method === 'tap')).toHaveLength(1);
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
    expect(h.fake.calls.filter((call) => call.method === 'tap')).toHaveLength(2);
  });

  it('waits out the transition before a point when only a keyboard check read the screen after the last action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { state: 'absent' } }));
    expect(await keyboardOn(h.handle).isShown()).toBe(false);

    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.calls.filter((call) => call.method === 'tap')).toHaveLength(2);
  });

  it('keeps agent-origin point actions immediate', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const startedAt = Date.now();

    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, operation());

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.lastArgs('tap')).toEqual({ point: { x: 10, y: 20 } });
    expect(h.fake.methods().slice(-2)).toEqual(['tap', 'settle']);
  });

  it('does not tap at a point whose transition wait was cancelled', async () => {
    const h = harness({ transition: 300 });
    await openHandle(h);
    const controller = new AbortController();
    const pending = h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, { ...test(), signal: controller.signal });
    setTimeout(() => controller.abort(), 20);

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('tap');
  });

  it('ends a point tap transition at its action budget without tapping', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const startedAt = Date.now();

    await expect(h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    await sleep(200);
    expect(h.fake.methods()).not.toContain('tap');
  });

  it('counts captures between consecutive screen swipes toward the transition budget', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const screen = await screenRootOf(h);
    await h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    const firstSwipeAt = Date.now();
    h.fake.respond('snapshot', async () => { await sleep(50); return SETTINGS_SNAPSHOT; });
    const nextScreen = await screenRootOf(h);

    await h.handle.perform!(nextScreen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());

    expect(Date.now() - firstSwipeAt).toBe(170);
    expect(h.fake.calls.filter((call) => call.method === 'swipe')).toHaveLength(2);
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
    expect(h.fake.of('swipe')).toHaveLength(1);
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
    expect(h.fake.methods()).not.toContain('swipe');
  });

  it('ends a screen-swipe transition at its action budget without sending a gesture', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const startedAt = Date.now();

    await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    await sleep(200);
    expect(h.fake.methods()).not.toContain('swipe');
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
      expect(h.fake.methods()).not.toContain('swipe');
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
    expect(h.fake.calls.filter((call) => call.method === 'swipe')).toHaveLength(1);
  });

  it('reports cancellation when the caller aborts a capped transition wait', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const controller = new AbortController();
    const pending = h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, { ...test(), signal: controller.signal, timeoutMs: 20 });
    setTimeout(() => controller.abort(), 10);

    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.methods()).not.toContain('swipe');
  });

  it('ends an arriving control transition at its action budget without tapping', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(20);
    expect(h.fake.methods()).not.toContain('tap');
  });

  async function tapsAtOnce(h: Harness, node: SemanticNode): Promise<void> {
    vi.setTimerTickMode('manual');
    try {
      const pending = h.handle.perform!(node.ref, { kind: 'tap' }, test());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBe(0);
      expect(h.fake.lastArgs('tap').target.label).toBe(node.name);
      await pending;
    } finally {
      vi.setTimerTickMode('nextTimerAsync');
    }
  }

  it('acts at once when the screen\'s layout did not change', async () => {
    const h = harness();
    await openHandle(h);
    await observed(h, 'About');
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    const looks = h.fake.of('snapshot').length;
    await tapsAtOnce(h, await observed(h, 'About'));
    expect(h.fake.of('snapshot')).toHaveLength(looks + 1);
  });

  it('holds a tap on an unchanged screen until 100 ms after the last action when the control was located sooner', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    const about = await observed(h, 'About');
    const looks = h.fake.of('snapshot').length;

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(100);
    expect(h.fake.of('snapshot')).toHaveLength(looks + 1);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it.each([
    ['ios', '650 ms after its last change was read, once frames stop', true, 0, 850],
    ['ios', '650 ms after a later read of another change', true, 500, 1_250],
    ['ios', 'after another round when the read that follows the wait shows another change', true, 700, 1_500],
    ['ios', 'no sooner than the whole transition while frames still change', false, 0, 2_000],
    ['android', '300 ms after its last change was read, once frames stop', true, 0, 600],
    ['android', '300 ms after a later read of another change', true, 500, 900],
    ['android', 'no sooner than the whole transition while frames still change', false, 0, 2_000],
  ] as const)('taps on a changed %s screen %s', async (platform, _name, settled, changesAt, expected) => {
    const h = harness({ platform, transition: 2_000 });
    await openHandle(h);
    h.fake.respond('settle', () => ({ settled, waitedMs: 0, frames: 0 }));
    await sleep(2_100);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(200);
    h.fake.respond('snapshot', () => (changesAt > 0 && Date.now() - tappedAt >= changesAt ? settingsWith({ ...SHEET_BUTTON, identifier: 'moved' }) : settingsWith(SHEET_BUTTON)));
    await observed(h, 'About');
    await sleep(400);

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(expected);
  });

  const SHEET_BUTTON: NodeFixture = { depth: 1, role: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } };

  const PLAIN_WINDOW: NodeFixture = { depth: 1, role: 'Window', subrole: 'UIWindow', rect: { x: 0, y: 0, width: 390, height: 844 } };

  function staged(controllers: readonly string[], sheet: 'none' | 'empty' | 'full', ...content: NodeFixture[]) {
    const full = { x: 0, y: 0, width: 390, height: 844 };
    return settingsWith(
      { depth: 1, role: 'Window', subrole: 'UIWindow', rect: full },
      { depth: 2, role: 'Other', subrole: 'UITransitionView', windowId: 'root', rect: full },
      { depth: 3, role: 'Other', subrole: 'UIViewControllerWrapperView', rect: full },
      ...controllers.map((windowId): NodeFixture => ({ depth: 4, role: 'Other', windowId, rect: full })),
      ...(sheet === 'none' ? [] : [{ depth: 2, role: 'Other', subrole: 'UITransitionView', windowId: 'sheet', rect: full }]),
      ...(sheet === 'full' ? [SHEET_BUTTON] : []),
      ...content,
    );
  }

  it.each([
    ['100 ms after content changed on the same screen', staged(['a'], 'none'), staged(['a'], 'none', SHEET_BUTTON), undefined, 300],
    ['100 ms after a push let go of the screen before it', staged(['a'], 'none'), staged(['a', 'b'], 'none', SHEET_BUTTON), staged(['b'], 'none', { ...SHEET_BUTTON, label: 'Next' }), 600],
    ['100 ms after the container of a dismissed sheet is gone, not once its content is', staged(['a'], 'full'), staged(['a'], 'empty'), staged(['a'], 'none'), 600],
    ['650 ms after a sheet came in', staged(['a'], 'none'), staged(['a'], 'full'), undefined, 950],
    ['650 ms after an action sheet came in that has no container of its own', staged(['a'], 'none'), staged(['a'], 'none', { ...SHEET_BUTTON, role: 'Sheet' }), undefined, 950],
    ['650 ms after any change, and once frames stop for 150 ms, when no view has an id', settingsWith(PLAIN_WINDOW), settingsWith(PLAIN_WINDOW, SHEET_BUTTON), undefined, 1_000],
  ])('taps on an iOS simulator %s', async (_name, before, during, after, expected) => {
    const h = harness({ transition: 2_000 });
    h.fake.respond('snapshot', () => before);
    h.fake.respond('settle', async ({ quietMs }) => {
      await sleep(quietMs);
      return { settled: true, waitedMs: quietMs, frames: 0 };
    });
    await openHandle(h);
    await sleep(2_100);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    h.fake.respond('snapshot', () => (after !== undefined && Date.now() - tappedAt >= 450 ? after : during));
    await sleep(200);

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(expected);
  });

  const LIST: Rect = { x: 0, y: 100, width: 390, height: 700 };

  function androidStage(views: Readonly<Record<number, Rect>>, windowId = 'app', ...content: NodeFixture[]) {
    const ids = Object.entries(views).map(([viewId, rect]): NodeFixture => ({ depth: 1, role: 'android.view.ViewGroup', viewId: Number(viewId), windowId, rect }));
    return settingsWith(...ids, ...content);
  }

  it.each([
    ['150 ms after content was added to the same screen', androidStage({ 1: LIST, 2: SHEET_BUTTON.rect!, 3: SHEET_BUTTON.rect! }), 350],
    ['300 ms after another page took the place of the one before it', androidStage({ 7: LIST, 8: { ...LIST, y: 60 } }), 650],
    ['300 ms after a page came in over one that stays', androidStage({ 1: LIST, 2: SHEET_BUTTON.rect!, 9: LIST }), 650],
    ['300 ms after a page that waited off the screen moved in', androidStage({ 1: { ...LIST, x: -390 }, 2: SHEET_BUTTON.rect! }), 650],
    ['300 ms after a dialog came in as a window of its own', androidStage({ 1: LIST, 2: SHEET_BUTTON.rect! }, 'app', { ...SHEET_BUTTON, windowId: 'dialog' }), 650],
  ])('taps on an Android emulator %s', async (_name, after, expected) => {
    const h = harness({ platform: 'android', transition: 2_000 });
    h.fake.respond('snapshot', () => androidStage({ 1: LIST, 2: SHEET_BUTTON.rect! }));
    h.fake.respond('settle', async ({ quietMs }) => {
      await sleep(quietMs);
      return { settled: true, waitedMs: quietMs, frames: 0 };
    });
    await openHandle(h);
    await sleep(2_100);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    h.fake.respond('snapshot', () => after);
    await sleep(200);

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(expected);
  });

  it('finds a control of the screen a push leaves only until the push ends, and one of the next screen at once', async () => {
    const h = harness({ transition: 2_000 });
    const page = (identifier: string): NodeFixture => ({ depth: 5, role: 'Button', label: identifier, identifier, rect: { x: 0, y: 200, width: 390, height: 44 } });
    const view = (windowId: string): NodeFixture => ({ depth: 4, role: 'Other', windowId, rect: { x: 0, y: 0, width: 390, height: 844 } });
    h.fake.respond('snapshot', () => staged([], 'none', view('a'), page('old')));
    await openHandle(h);
    await sleep(2_100);
    const [old] = await h.handle.locate!(testIdQuery('old'), operation());
    if (old === undefined) throw new Error('the control was not located');
    await h.handle.perform!(old.ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    h.fake.respond('snapshot', () => (Date.now() - tappedAt < 500 ? staged([], 'none', view('a'), page('old'), view('b'), page('new')) : staged([], 'none', view('b'), page('new'))));
    await sleep(200);

    expect(await h.handle.locate!(testIdQuery('new'), operation())).toHaveLength(1);
    expect(Date.now() - tappedAt).toBe(200);
    expect(await h.handle.locate!(testIdQuery('old'), operation())).toEqual([]);
    expect(Date.now() - tappedAt).toBe(500);
  });

  it.each([
    ['holds a tap in a dialog that came in after the transition until 650 ms after it was read', 'Sheet', SETTINGS_SNAPSHOT, 650],
    ['holds a tap in a dialog that came in after the transition in a window that was there before', 'Sheet', staged(['a'], 'none'), 650],
    ['taps at once on other content that came in after the transition', 'Other', SETTINGS_SNAPSHOT, 0],
  ] as const)('%s', async (_name, container, before, expected) => {
    const h = harness({ transition: 120 });
    h.fake.respond('snapshot', () => before);
    h.fake.respond('settle', async ({ quietMs }) => {
      await sleep(quietMs);
      return { settled: true, waitedMs: quietMs, frames: 0 };
    });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    await observed(h, 'About');
    await sleep(100);
    const rect = { x: 60, y: 520, width: 140, height: 48 };
    h.fake.respond('snapshot', () => ({
      ...before,
      nodes: [...before.nodes, { depth: 2, role: container, label: 'Save Password?', rect: { x: 40, y: 320, width: 320, height: 260 } }, { depth: 3, role: 'button', label: 'Not Now', rect }],
    }));
    const readAt = Date.now();
    const notNow = await observed(h, 'Not Now');

    await h.handle.perform!(notNow.ref, { kind: 'tap' }, test());

    expect(Date.now() - readAt).toBe(expected);
    expect(h.fake.tapped().at(-1)).toBe('Not Now');
  });

  it('waits out the transition when a read right after the last action still listed the screen before it', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    const about = await observed(h, 'About');
    h.fake.respond('snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it.each([
    ['role', { role: 'switch' }],
    ['test id', { identifier: 'CloseButton' }],
  ] as const)('waits out the transition when a control in an unchanged place has another %s', async (_name, change) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.label === 'Back' ? { ...node, ...change } : node) }));
    await sleep(100);

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(120);
  });

  it.each(['fill', 'swipe'] as const)('decides the wait on the read a %s takes for itself, so a control that arrived during it is not missed', async (kind) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(100);
    const target = await observed(h, kind === 'fill' ? 'Search' : 'Scroller');
    h.fake.respond('snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!(target.ref, kind === 'fill' ? { kind, value: 'wifi', sensitive: false } : { kind, direction: 'up', distance: 0.5, durationMs: 400 }, test());

    expect(Date.now() - tappedAt).toBe(120);
  });

  it.each(['back()', "alert('dismiss')"] as const)('waits out the transition before a tap after %s when the only read since the tap before came within 100 ms of it', async (kind) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    await observed(h, 'About');
    await (kind === 'back()' ? h.handle.back!(test()) : contextOn(h.handle).alert('dismiss'));
    const closedAt = Date.now();

    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());

    expect(Date.now() - closedAt).toBe(120);
  });

  it('reads the screen again before acting at once when the only read since the last action started right after it, however long it took', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    h.fake.respond('snapshot', async () => {
      await sleep(300);
      return SETTINGS_SNAPSHOT;
    });
    const about = await observed(h, 'About');

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(600);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it('waits out the transition before a point tap when the only read since the last action started before it', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    await sleep(600);
    const about = await observed(h, 'About');
    h.fake.respond('snapshot', async () => {
      await sleep(300);
      return SETTINGS_SNAPSHOT;
    });
    const reading = observed(h, 'About');
    await sleep(10);
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await reading;

    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(500);
  });

  it('waits out the transition when the reads after a swipe show a sheet that arrived after the control was located', async () => {
    const h = harness({ transition: 600 });
    await openHandle(h);
    await sleep(700);
    const root = await screenRootOf(h);
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    const swipedAt = Date.now();
    await sleep(100);
    const about = await observed(h, 'About');
    h.fake.respond('snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - swipedAt).toBe(600);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it('decides a drag\'s wait on the read its target was located on, where a sheet arrived', async () => {
    const h = harness({ transition: 600 });
    await openHandle(h);
    await sleep(700);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(100);
    const [source] = await h.handle.locate!(testIdQuery('ABOUT'), operation());
    h.fake.respond('snapshot', () => settingsWith(SHEET_BUTTON));
    const [destination] = await h.handle.locate!(testIdQuery('BackButton'), operation());
    if (source === undefined || destination === undefined) throw new Error('drag ends not located');

    await h.handle.perform!(source.ref, { kind: 'dragTo', target: destination.ref }, test());

    expect(Date.now() - tappedAt).toBe(600);
  });

  it('sends no scroll and asks for the locator again when the screen changed between the transition check and the scroll\'s first read', async () => {
    const h = harness({ transition: 600 });
    await openHandle(h);
    await sleep(700);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('snapshot', () => settingsWith(SHEET_BUTTON));

    await expect(h.handle.perform!(scroller.ref, { kind: 'scrollTo', edge: 'bottom' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods()).not.toContain('swipe');
  });

  it.each([
    ['left nodes out', { ...SETTINGS_SNAPSHOT, truncated: true }],
    ['shows the keyboard', { ...SETTINGS_SNAPSHOT, keyboard: { state: 'visible' as const, frame: { x: 0, y: 583, width: 390, height: 261 } } }],
  ])('sends no scroll and asks for the locator again when the scroll\'s first read %s with the same layout', async (_name, snapshot) => {
    const h = harness({ transition: 600 });
    await openHandle(h);
    await sleep(700);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    const scroller = await observed(h, 'Scroller');
    h.fake.respond('snapshot', () => snapshot);
    h.fake.respond('swipe', () => {
      throw new Error('scrolled');
    });

    await expect(h.handle.perform!(scroller.ref, { kind: 'scrollTo', edge: 'bottom' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods()).not.toContain('swipe');
  });

  it('waits out the transition when the read after the last action left nodes out', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    await sleep(100);
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true }));

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(120);
  });

  it('acts at once after alert(\'dismiss\') when a read while the alert was up shows the screen it leaves', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    await sleep(100);
    await observed(h, 'About');
    await contextOn(h.handle).alert('dismiss');
    await sleep(100);

    await tapsAtOnce(h, await observed(h, 'About'));
  });

  it('gives a control that came with the last action the transition budget before acting on it', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { depth: 1, role: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } },
      ],
    }));
    const startedAt = Date.now();
    const submit = await observed(h, 'Submit');
    await h.handle.perform!(submit.ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    expect(h.fake.tapped().at(-1)).toBe('Submit');
  });

  it('acts on a control that came with the last action where a fresh snapshot lists it once the budget has passed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const submit = (y: number) => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { depth: 1, role: 'android.widget.Button', label: 'Submit', identifier: 'submit', rect: { x: 0, y, width: 390, height: 44 } },
      ],
    });
    h.fake.respond('snapshot', () => submit(2000));
    const inFlight = await observed(h, 'Submit');
    h.fake.respond('snapshot', () => submit(600));
    await h.handle.perform!(inFlight.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('tap')).toMatchObject({ point: { x: 195, y: 622 }, target: { label: 'Submit' } });

    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('snapshot', () => submit(600));
    const landed = await observed(h, 'Submit');
    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
    const presses = h.fake.of('tap').length;
    await expect(h.handle.perform!(landed.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.of('tap')).toHaveLength(presses);
  });

  it('does not tap when a native button becomes a tab during relocation', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...SETTINGS_NODES, { depth: 1, role: 'button', label: 'Chat' }],
    }));
    const chat = await observed(h, 'Chat');
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { depth: 1, role: 'tab-bar' },
        { depth: 2, role: 'button', label: 'Chat' },
        { depth: 2, role: 'button', label: 'Orders' },
      ],
    }));
    const presses = h.fake.of('tap').length;
    await expect(h.handle.perform!(chat.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.of('tap')).toHaveLength(presses);

    await h.handle.perform!((await observed(h, 'Chat')).ref, { kind: 'tap' }, test());
    expect(h.fake.tapped().at(-1)).toBe('Chat');
  });

  it.each(
    [['tap', 'measured'], ['fill', 'measured'], ['type', 'measured'], ['focused character', 'measured'], ['tap', 'tree']] as const,
  )('reobserves after %s when %s keyboard state changes before the control moves', async (action, signal) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const visible = signal === 'measured'
      ? { ...SETTINGS_SNAPSHOT, keyboard: { state: 'visible' as const, frame: { x: 0, y: 580, width: 390, height: 264 } } }
      : { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, { role: 'Keyboard', onKeyboard: true, rect: { x: 0, y: 580, width: 390, height: 264 } }] };
    const search = await observed(h, 'Search');
    if (action === 'type') await h.handle.keyboard!.type({ text: 'blue', replace: false }, test());
    else if (action === 'focused character') await h.handle.keyboard!.press({ key: 'a' }, test());
    else if (action === 'fill') await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
    else await h.handle.perform!(search.ref, { kind: action }, test());
    h.fake.respond('snapshot', () => visible);
    const stale = await observed(h, 'About');
    h.fake.respond('snapshot', () => ({
      ...visible,
      nodes: visible.nodes.map(node => node.identifier === 'ABOUT' || node.label === 'About'
        ? { ...node, rect: { x: 0, y: 200, width: 390, height: 44 } } : node),
    }));
    await h.handle.perform!(stale.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('tap')).toMatchObject({ point: { x: 195, y: 222 }, target: { label: 'About' } });
  });

  it('reobserves after a keyboard dismiss hides the keyboard before the control moves', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { state: 'visible' as const, frame: { x: 0, y: 580, width: 390, height: 264 } } }));
    await observed(h, 'Search');
    await h.surface.dismissKeyboard(test(), h.surface.inputBudget('keyboard dismiss', test()));
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { state: 'absent' } }));
    const stale = await observed(h, 'About');
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT, keyboard: { state: 'absent' },
      nodes: SETTINGS_NODES.map(node => node.identifier === 'ABOUT' || node.label === 'About'
        ? { ...node, rect: { x: 0, y: 200, width: 390, height: 44 } } : node),
    }));
    await h.handle.perform!(stale.ref, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('tap')).toMatchObject({ point: { x: 195, y: 222 }, target: { label: 'About' } });
  });

  it.each(['type', 'fill'] as const)('keeps unchanged controls immediate after %s when keyboard state is unchanged', async action => {
    for (const visible of [false, true]) {
      const h = harness({ transition: 120 });
      await openHandle(h);
      await sleep(150);
      h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT,
        keyboard: visible ? { state: 'visible' as const, frame: { x: 0, y: 580, width: 390, height: 264 } } : { state: 'absent' },
      }));
      const search = await observed(h, 'Search');
      if (action === 'type') await h.handle.keyboard!.type({ text: 'blue', replace: false }, test());
      else await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
      await sleep(100);
      await tapsAtOnce(h, await observed(h, 'About'));
    }
  });

  it('acts on the alike control nearest where it was when the list around it changed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const remove = (y: number) => ({ depth: 1, role: 'button', label: 'Delete', identifier: 'delete', rect: { x: 0, y, width: 390, height: 44 } });
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, remove(200), remove(300)] }));
    const [, rowB] = await h.handle.locate!(testIdQuery('delete'), operation());
    if (rowB === undefined) throw new Error('row B not located');
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, remove(310), remove(410)] }));

    await h.handle.perform!(rowB.ref, { kind: 'tap' }, test());

    expect(h.fake.lastArgs('tap')).toMatchObject({ point: { x: 195, y: 332 }, target: { label: 'Delete' } });
  });

  it('swipes an Android scroll view when only an unrelated control moved while the screen settled after a launch', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    const captured = golden('android', 'choice-controls') as { nodes: NodeFixture[] };
    let captures = 0;
    h.fake.respond('snapshot', async () => {
      await sleep(55);
      captures += 1;
      if (captures < 4) return captured;
      return { ...captured, nodes: captured.nodes.map((node) => node.identifier === 'size-small' && node.rect !== undefined ? { ...node, rect: { ...node.rect, y: node.rect.y + 12 } } : node) };
    });
    await openHandle(h);
    const scroller = [...walk(await screenRootOf(h))].find((node) => node.attributes?.['class'] === 'android.widget.ScrollView' && node.rect?.y === 80);
    if (scroller === undefined) throw new Error('scroll view not observed');

    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'up', distance: 0.5, durationMs: 50 }, { ...test(), timeoutMs: 430 });

    expect(h.fake.methods()).toContain('swipe');
  });

  it('taps an iOS text listed inside an alike StaticText at the same bounds', async () => {
    const h = harness({ transition: 120 });
    h.fake.respond('snapshot', () => golden('ios', 'login-form'));
    await openHandle(h);
    const hint = await observed(h, 'Use tester@tester.army / benchmark123');

    await h.handle.perform!(hint.ref, { kind: 'tap' }, test());

    expect(h.fake.tapped()).toEqual([hint.name]);
  });

  for (const origin of ['test', 'agent'] as const) {
    it.each([
      ['an iOS text inside an alike StaticText', 'ios', 'login-form', (node: SemanticNode) => node.name === 'Use tester@tester.army / benchmark123'],
      ['an Android scroll view inside unnamed wrappers', 'android', 'choice-controls', (node: SemanticNode) => node.attributes?.['class'] === 'android.widget.ScrollView' && node.rect?.y === 80],
    ] as const)(`swipes %s at the same bounds for ${origin}`, async (_name, platform, scenario, matches) => {
      const h = harness({ platform, transition: 0 });
      h.fake.respond('snapshot', () => golden(platform, scenario));
      await openHandle(h);
      const target = [...walk(await screenRootOf(h))].find(matches);
      if (target === undefined) throw new Error('target not observed');

      await h.handle.perform!(target.ref, { kind: 'swipe', direction: 'up', distance: 0.5, durationMs: 400 }, { ...operation(), origin });

      expect(h.fake.methods()).toContain('swipe');
    });
  }

  it('gives a control that moved with the last action the budget too, and skips it once the budget has elapsed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) =>
        node.identifier === 'ABOUT' || node.label === 'About' ? { ...node, rect: { x: 0, y: 300, width: 390, height: 44 } } : node,
      ),
    }));
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    await sleep(150);
    await tapsAtOnce(h, await observed(h, 'About'));
  });

  it('fills, goes back, and taps at a point without settling; the agent keeps the settle path', async () => {
    const h = harness();
    await openHandle(h);
    await sleep(500);
    const search = await observed(h, 'Search');
    await h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test());
    expect(h.fake.lastArgs('fill')).toMatchObject({ target: { label: 'Search' }, text: 'blue' });
    await h.handle.back!(test());
    expect(h.fake.methods().at(-1)).toBe('back');
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, test());
    expect(h.fake.lastArgs('tap')).toEqual({ point: { x: 10, y: 20 } });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'doubleTap' }, test());
    expect(h.fake.lastArgs('multiTap')).toEqual({ point: { x: 10, y: 20 }, count: 2 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'longPress', durationMs: 700 }, test());
    expect(h.fake.lastArgs('longPress')).toEqual({ point: { x: 10, y: 20 }, durationMs: 700 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'longPress' }, test());
    expect(h.fake.lastArgs('longPress')).toEqual({ point: { x: 10, y: 20 }, durationMs: 1000 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 10, y: 300 } }, test());
    expect(h.fake.lastArgs('swipe')).toEqual({ from: { x: 10, y: 20 }, to: { x: 10, y: 300 }, durationMs: 300 });
    await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 10, y: 300 }, durationMs: 400 }, test());
    expect(h.fake.lastArgs('swipe')).toEqual({ from: { x: 10, y: 20 }, to: { x: 10, y: 300 }, durationMs: 400 });
    expect(h.handle.pointerActions).toEqual({ kinds: ['tap', 'doubleTap', 'longPress', 'swipeTo'] });

    expect(h.fake.methods()).not.toContain('settle');
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(), origin: 'agent' });
    expect(h.fake.methods().slice(-2)).toEqual(['tap', 'settle']);
    const presses = h.fake.calls.filter((call) => call.method === 'tap');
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

    const drag = { from: { x: 195, y: expect.any(Number) }, to: { x: 195, y: expect.any(Number) }, durationMs: 400 };

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, step);
    expect(h.fake.lastArgs('swipe')).toEqual(drag);
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, step);
    expect(h.fake.lastArgs('swipe')).toEqual(drag);

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, agent);
    expect(h.fake.lastArgs('swipe')).toEqual(drag);
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, agent);
    expect(h.fake.lastArgs('swipe')).toEqual(drag);
    expect(h.fake.of('swipe')).toHaveLength(4);
  });

  it('re-reads a control until it rests before a test acts on it after a gesture that skipped the stabilization wait', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    let reads = 0;
    h.fake.respond('snapshot', () => {
      reads += 1;
      const y = reads === 1 ? 150 : 180;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.role === 'Cell' && node.label === 'About' ? { ...node, rect: { ...node.rect!, y } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    expect(reads).toBe(3);
    expect(h.fake.methods().slice(-2)).toEqual(['snapshot', 'tap']);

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

    h.fake.respond('swipe', () => sleep(700));
    await expect(
      h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, { ...test(), timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });

    let reads = 0;
    h.fake.respond('snapshot', () => {
      reads += 1;
      const y = reads === 1 ? 150 : 180;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.role === 'Cell' && node.label === 'About' ? { ...node, rect: { ...node.rect!, y } } : node)) };
    });
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    expect(reads).toBe(3);
    expect(h.fake.methods().slice(-2)).toEqual(['snapshot', 'tap']);
  });

  it('keeps the input checks on every re-read, so a field that turned disabled after a gesture is never filled', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const search = await observed(h, 'Search');
    let reads = 0;
    h.fake.respond('snapshot', () => {
      reads += 1;
      const field = reads === 1 ? {} : { enabled: false };
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.label === 'Search' ? { ...node, ...field, rect: { ...node.rect!, y: 220 + reads * 10 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await expect(h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
    });
    expect(h.fake.methods()).not.toContain('fill');
  });

  it('stops re-reading a moving control once the action budget cannot fit another poll, and sends nothing', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    let reads = 0;
    h.fake.respond('snapshot', () => {
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.role === 'Cell' && node.label === 'About' ? { ...node, rect: { ...node.rect!, y: 120 + reads * 10 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 150 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(h.fake.methods()).not.toContain('tap');
  });

  it('re-reads a control before a node swipe too, so the swipe starts from where the control rests', async () => {
    autoAdvanceTimers();
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const scroller = await observed(h, 'Scroller');
    let reads = 0;
    h.fake.respond('snapshot', () => {
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.label === 'Scroller' ? { ...node, rect: { ...node.rect!, y: 350 } } : node)) };
    });

    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    expect(reads).toBe(2);
    expect(h.fake.lastArgs('swipe')).toEqual({ from: { x: 195, y: 650 }, to: { x: 195, y: 450 }, durationMs: 400 });
  });

  it('refuses a point swipe that ends outside the screen the last read showed, and sends nothing', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await screenRootOf(h);

    await expect(h.handle.performAt!({ x: 201, y: 261 }, { kind: 'swipeTo', target: { x: 201, y: 5000 } }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
      message: 'swipeTo at point failed: point (201, 5000) is outside the 390x844 screen. Nothing was sent.',
    });
    expect(h.fake.methods()).not.toContain('swipe');
  });

  describe('scroll containers', () => {
    const LIST_SNAPSHOT = {
      ...SETTINGS_SNAPSHOT,
      nodes: [
        { depth: 0, role: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
        { depth: 1, role: 'ScrollView', rect: { x: 0, y: 100, width: 390, height: 600 } },
        { depth: 2, role: 'button', label: 'Row 5', rect: { x: 0, y: 380, width: 390, height: 40 } },
        { depth: 2, role: 'button', label: 'Row 9', rect: { x: 0, y: 650, width: 390, height: 40 } },
        { depth: 2, role: 'button', label: 'Row 12', rect: { x: 0, y: 680, width: 390, height: 20 } },
        { depth: 2, role: 'button', label: 'Row 1', rect: { x: 0, y: 100, width: 390, height: 40 } },
        { depth: 2, role: 'button', label: 'Row 13', rect: { x: 0, y: 680, width: 390, height: 40 } },
        { depth: 2, role: 'button', label: 'Card', rect: { x: 0, y: 650, width: 390, height: 400 } },
        { depth: 1, role: 'button', label: 'Continue', rect: { x: 0, y: 760, width: 390, height: 60 } },
      ],
    };

    const hiddenPast = (above: boolean, below: boolean) => ({
      ...LIST_SNAPSHOT,
      nodes: LIST_SNAPSHOT.nodes.map((node) => (node.role === 'ScrollView' ? { ...node, hiddenAbove: above, hiddenBelow: below } : node)),
    });

    const LIST_DOWN = { from: { x: 195, y: 550 }, to: { x: 195, y: 250 }, durationMs: 400 };

    async function listHarness(snapshot: object = LIST_SNAPSHOT): Promise<Harness> {
      const h = harness({ settle: false, transition: 0 });
      h.fake.respond('snapshot', () => snapshot);
      await openHandle(h);
      return h;
    }

    const pans = (h: Harness) => h.fake.of('swipe');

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
        { from: { x: 195, y: 410 }, to: { x: 195, y: 390 }, durationMs: 400 },
        { from: { x: 195, y: 805 }, to: { x: 195, y: 775 }, durationMs: 400 },
      ]);
    });

    it('reads the screen again for its containers when an action came after the last read', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'Continue')).ref, { kind: 'tap' }, operation());
      h.fake.respond('snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.role === 'ScrollView' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([{ from: { x: 195, y: 700 }, to: { x: 195, y: 500 }, durationMs: 400 }]);
    });

    it('reads the screen again for its containers when the last read is more than half a second old', async () => {
      const h = await listHarness();
      const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
      const moved = {
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.role === 'ScrollView' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      };

      const root = await screenRootOf(h);
      h.fake.respond('snapshot', () => moved);
      await sleep(500);
      await h.handle.perform!(root.ref, swipe, operation());
      expect(pans(h)).toEqual([LIST_DOWN]);

      h.fake.respond('snapshot', () => LIST_SNAPSHOT);
      await screenRootOf(h);
      h.fake.respond('snapshot', () => moved);
      await sleep(501);
      await h.handle.perform!(root.ref, swipe, operation());
      expect(pans(h)).toEqual([LIST_DOWN, { from: { x: 195, y: 700 }, to: { x: 195, y: 500 }, durationMs: 400 }]);
    });

    it('swipes the visible scroll container under the centre, past a hidden one and one with no height', async () => {
      const h = await listHarness({
        ...LIST_SNAPSHOT,
        nodes: [
          ...LIST_SNAPSHOT.nodes,
          { depth: 2, role: 'ScrollView', invisible: true, rect: { x: 0, y: 300, width: 390, height: 200 } },
          { depth: 2, role: 'ScrollView', rect: { x: 0, y: 422, width: 390, height: 0 } },
        ],
      });
      await h.handle.perform!((await screenRootOf(h)).ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([LIST_DOWN]);
    });

    it('swipes a native list that fills part of the screen, and brings its rows into view within it', async () => {
      const h = await listHarness({
        ...SETTINGS_SNAPSHOT,
        nodes: [
          { depth: 0, role: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
          { depth: 1, role: 'RecyclerView', rect: { x: 0, y: 300, width: 390, height: 300 } },
          { depth: 2, role: 'button', label: 'Row 8', rect: { x: 0, y: 580, width: 390, height: 40 } },
        ],
      });
      const root = await screenRootOf(h);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      await h.handle.perform!((await observed(h, 'Row 8')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([
        { from: { x: 195, y: 525 }, to: { x: 195, y: 375 }, durationMs: 400 },
        { from: { x: 195, y: 525 }, to: { x: 195, y: 375 }, durationMs: 800 },
      ]);
    });

    it('measures the screen after reading it again, so a rotated screen is swiped across its new size', async () => {
      const h = harness({ settle: false, transition: 0 });
      await openHandle(h);
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, operation());
      h.fake.respond('snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        viewport: { width: 844, height: 390 },
        nodes: [{ depth: 0, role: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 844, height: 390 } }],
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(h.fake.lastArgs('swipe')).toEqual({ from: { x: 422, y: 292.5 }, to: { x: 422, y: 97.5 }, durationMs: 400 });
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
      h.fake.respond('swipe', () => sleep(700));
      await expect(
        h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, { ...operation(), timeoutMs: 1000 }),
      ).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
      expect(pans(h)).toHaveLength(1);

      h.fake.respond('swipe', () => ({}));
      h.fake.respond('snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.role === 'ScrollView' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(h.fake.lastArgs('swipe')).toEqual({ from: { x: 195, y: 700 }, to: { x: 195, y: 500 }, durationMs: 400 });
    });

    it('does not drag a node inside its scroll container (a row flush with an edge included) or a node outside any container', async () => {
      const h = await listHarness();
      for (const name of ['Row 9', 'Row 5', 'Row 1', 'Row 12', 'Continue']) {
        await h.handle.perform!((await observed(h, name)).ref, { kind: 'scrollIntoView' }, operation());
      }
      expect(pans(h)).toEqual([]);
    });

    it('drags a row that something in front of its scroll container covers to the middle, unless the container is covered too', async () => {
      const covered = (...labels: readonly (string | undefined)[]) => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (labels.includes(node.label) ? { ...node, hittable: false } : node)),
      });
      const h = await listHarness(covered('Row 9'));
      await h.handle.perform!((await observed(h, 'Row 9')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([{ from: { x: 195, y: 550 }, to: { x: 195, y: 280 }, durationMs: 800 }]);
      const behindSheet = await listHarness(covered('Row 9', undefined));
      await behindSheet.handle.perform!((await observed(behindSheet, 'Row 9')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(behindSheet)).toEqual([]);
    });

    it("drags a node that reaches past its scroll container's edge to the middle", async () => {
      const h = await listHarness();
      await h.handle.perform!((await observed(h, 'Row 13')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([{ from: { x: 195, y: 550 }, to: { x: 195, y: 250 }, durationMs: 800 }]);
    });

    it('drags every part of a move longer than one drag', async () => {
      const h = await listHarness();
      await h.handle.perform!((await observed(h, 'Card')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([
        { from: { x: 195, y: 550 }, to: { x: 195, y: 325 }, durationMs: 800 },
        { from: { x: 195, y: 550 }, to: { x: 195, y: 325 }, durationMs: 800 },
      ]);
    });

    it('drags a row flush with an edge that has content hidden past it, since a row is clipped to the screen', async () => {
      const h = await listHarness(hiddenPast(false, true));
      for (const name of ['Row 12', 'Row 1']) {
        await h.handle.perform!((await observed(h, name)).ref, { kind: 'scrollIntoView' }, operation());
      }
      expect(pans(h)).toEqual([{ from: { x: 195, y: 550 }, to: { x: 195, y: 260 }, durationMs: 800 }]);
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
          { depth: 2, role: 'HorizontalScrollView', rect: { x: 0, y: 360, width: 390, height: 120 } },
        ],
      });
      const root = await screenRootOf(h);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'left', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([LIST_DOWN, { from: { x: 97.5, y: 420 }, to: { x: 292.5, y: 420 }, durationMs: 400 }]);
    });

    it('sends no further drag of a split swipe once it is cancelled', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      const controller = new AbortController();
      h.fake.respond('swipe', async () => {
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
      const h = await listHarness({ ...LIST_SNAPSHOT, keyboard: { state: 'visible' as const, frame: { x: 0, y: 500, width: 390, height: 344 } } });
      await h.handle.perform!((await observed(h, 'Row 9')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([
        { from: { x: 195, y: 400 }, to: { x: 195, y: 215 }, durationMs: 800 },
        { from: { x: 195, y: 400 }, to: { x: 195, y: 215 }, durationMs: 800 },
      ]);
    });

    it('leaves a node where it is when the soft keyboard is up with unknown bounds', async () => {
      const h = await listHarness({ ...LIST_SNAPSHOT, keyboard: { state: 'visible' as const, frame: { x: 0, y: 844, width: 390, height: 0 } } });
      await h.handle.perform!((await observed(h, 'Row 13')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([]);
    });

    it('reads its scroll container from a full capture when snapshots keep interactive nodes only', async () => {
      const h = harness({ settle: false, transition: 0, snapshot: 'interactive' });
      const interactive = {
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.filter((node) => node.role !== 'ScrollView').map((node, index) => ({ ...node, depth: index === 0 ? 0 : 1 })),
      };
      h.fake.respond('snapshot', (args) => ((args as { interactiveOnly?: boolean } | undefined)?.interactiveOnly === true ? interactive : LIST_SNAPSHOT));
      await openHandle(h);
      await h.handle.perform!((await observed(h, 'Row 13')).ref, { kind: 'scrollIntoView' }, operation());
      expect(pans(h)).toEqual([{ from: { x: 195, y: 550 }, to: { x: 195, y: 250 }, durationMs: 800 }]);
    });

    it('reads the screen again for a screen swipe after an input that failed', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      h.fake.respond('tap', () => {
        throw new Error('press failed');
      });
      await expect(h.handle.perform!((await observed(h, 'Continue')).ref, { kind: 'tap' }, operation())).rejects.toThrow();
      h.fake.respond('snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.role === 'ScrollView' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([{ from: { x: 195, y: 700 }, to: { x: 195, y: 500 }, durationMs: 400 }]);
    });

    it('swipes above a soft keyboard that a keyboard check saw after the last read', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      h.fake.respond('snapshot', () => ({ ...LIST_SNAPSHOT, keyboard: { state: 'visible' as const, frame: { x: 0, y: 500, width: 390, height: 344 } } }));
      expect(await h.surface.keyboardShown(operation(), h.surface.inputBudget('keyboard check', operation()))).toBe(true);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      expect(pans(h)).toEqual([{ from: { x: 195, y: 400 }, to: { x: 195, y: 200 }, durationMs: 400 }]);
    });

    it('reads the screen again for a screen swipe after waiting out a transition', async () => {
      const h = harness({ settle: false, transition: 120 });
      h.fake.respond('snapshot', () => LIST_SNAPSHOT);
      await openHandle(h);
      const root = await screenRootOf(h);
      const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
      await h.handle.perform!(root.ref, swipe, test());
      await screenRootOf(h);
      h.fake.respond('snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: LIST_SNAPSHOT.nodes.map((node) => (node.role === 'ScrollView' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 400 } } : node)),
      }));
      await h.handle.perform!(root.ref, swipe, test());
      expect(pans(h)).toEqual([LIST_DOWN, { from: { x: 195, y: 700 }, to: { x: 195, y: 500 }, durationMs: 400 }]);
    });

    it('taps a control that the screen showed right before a screen swipe after one re-read 100 ms later', async () => {
      const h = harness({ settle: false, transition: 120 });
      h.fake.respond('snapshot', () => LIST_SNAPSHOT);
      await openHandle(h);
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'Continue')).ref, { kind: 'tap' }, test());
      h.fake.respond('snapshot', () => ({
        ...LIST_SNAPSHOT,
        nodes: [...LIST_SNAPSHOT.nodes, { depth: 1, role: 'button', label: 'Done', rect: { x: 0, y: 40, width: 390, height: 40 } }],
      }));
      await sleep(150);
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
      await sleep(100);
      const done = await observed(h, 'Done');
      const startedAt = Date.now();
      await h.handle.perform!(done.ref, { kind: 'tap' }, test());
      expect(Date.now() - startedAt).toBe(100);
    });

    it('does not count a scrollIntoView that sends no drag as an action', async () => {
      const h = await listHarness();
      const root = await screenRootOf(h);
      await h.handle.perform!((await observed(h, 'Row 5')).ref, { kind: 'scrollIntoView' }, test());
      const reads = h.fake.of('snapshot').length;
      await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
      expect(h.fake.of('snapshot')).toHaveLength(reads);
      expect(pans(h)).toEqual([LIST_DOWN]);
    });
  });

  it('swipes a node inside the part of its box above the soft keyboard', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      viewport: { width: 390, height: 844 },
      keyboard: { state: 'visible' as const, frame: { x: 0, y: 583, width: 390, height: 261 } },
    }));
    const scroller = await observed(h, 'Scroller');

    await h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());

    expect(h.fake.lastArgs('swipe')).toEqual({ from: { x: 195, y: 517.25 }, to: { x: 195, y: 385.75 }, durationMs: 400 });
  });

  it.each([
    ['a keyboard that covers the whole node', { state: 'visible' as const, frame: { x: 0, y: 300, width: 390, height: 544 } }, /the soft keyboard covers node/],
    ['a keyboard that is up with no bounds', { state: 'visible' as const, frame: { x: 0, y: 844, width: 390, height: 0 } }, /keyboard is up and its bounds are unknown/],
  ])('refuses a node swipe with %s, and sends nothing', async (_name, keyboard, message) => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, keyboard }));
    const scroller = await observed(h, 'Scroller');

    await expect(h.handle.perform!(scroller.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(message),
    });
    expect(h.fake.calls.filter((call) => call.method === 'swipe')).toHaveLength(0);
  });

  it('does not re-read a control after a gesture when the agent made it', async () => {
    const h = harness({ settle: false, transition: 0 });
    await openHandle(h);
    await sleep(0);
    const root = await screenRootOf(h);
    const about = await observed(h, 'About');
    const agent: EngineCall = { ...operation(), origin: 'agent' };
    const before = h.fake.of('snapshot').length;
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, agent);
    await h.handle.perform!(about.ref, { kind: 'tap' }, agent);
    expect(h.fake.of('snapshot')).toHaveLength(before);
  });

  it.each(['ios', 'android'] as const)('treats every control as arriving after a launch on %s, even one the previous screen also had, until nothing moves', async (platform) => {
    const h = harness({ platform, transition: 2_000 });
    h.fake.respond('settle', async ({ quietMs }) => {
      await sleep(quietMs);
      return { settled: true, waitedMs: quietMs, frames: 0 };
    });
    await openHandle(h);
    await sleep(2_100);
    await observed(h, 'About');
    await h.handle.openApp!({ restart: true }, test());
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    expect(Date.now() - startedAt).toBe(100);
  });

  function settingsWith(...extra: NodeFixture[]) {
    return { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, ...extra] };
  }

  it('waits before tapping a control that stayed in place when the last action added controls to the screen', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    h.fake.respond('snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it('waits before tapping a control that stayed in place after an alert\'s controls went away', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    h.fake.respond('snapshot', () => settingsWith(
      { depth: 1, role: 'alert', label: 'Saved', rect: { x: 40, y: 300, width: 310, height: 160 } },
      { depth: 2, role: 'button', label: 'OK', rect: { x: 40, y: 410, width: 310, height: 50 } },
    ));
    await sleep(150);
    await h.handle.perform!((await observed(h, 'OK')).ref, { kind: 'tap' }, test());
    const dismissedAt = Date.now();
    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - dismissedAt).toBe(120);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it('waits before tapping a control that stayed in place on Android when the old screen stays in the tree under a pushed one', async () => {
    const h = harness({ platform: 'android', transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const pushedAt = Date.now();
    h.fake.respond('snapshot', () => settingsWith(
      { depth: 1, role: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { ...SHEET_BUTTON, depth: 2, role: 'android.widget.Button' },
    ));

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - pushedAt).toBe(120);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it('waits before tapping a control that stayed in place on Android when the last action swapped a text row for one with another test id', async () => {
    const h = harness({ platform: 'android', transition: 120 });
    const row = (identifier: string): NodeFixture => ({ depth: 1, role: 'android.widget.TextView', label: 'Inbox', identifier, rect: { x: 0, y: 600, width: 390, height: 44 } });
    h.fake.respond('snapshot', () => settingsWith(row('row-a')));
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const pushedAt = Date.now();
    h.fake.respond('snapshot', () => settingsWith(row('row-b')));

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - pushedAt).toBe(120);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it('waits before tapping a control that stayed in place on Android when the last action moved a text row with a test id', async () => {
    const h = harness({ platform: 'android', transition: 120 });
    const row = (y: number): NodeFixture => ({ depth: 1, role: 'android.widget.TextView', label: 'Inbox', identifier: 'inbox', rect: { x: 0, y, width: 390, height: 44 } });
    h.fake.respond('snapshot', () => settingsWith(row(600)));
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const pushedAt = Date.now();
    h.fake.respond('snapshot', () => settingsWith(row(650)));

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(Date.now() - pushedAt).toBe(120);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it('acts at once on Android when only the text and width of a text row with a test id changed with the last action', async () => {
    const h = harness({ platform: 'android', transition: 120 });
    const row: NodeFixture = { depth: 1, role: 'android.widget.TextView', label: 'Count 1', identifier: 'count', rect: { x: 0, y: 600, width: 80, height: 44 } };
    h.fake.respond('snapshot', () => settingsWith(row));
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('snapshot', () => settingsWith({ ...row, label: 'Count 10', rect: { x: 0, y: 600, width: 96, height: 44 } }));
    await sleep(100);

    await tapsAtOnce(h, await observed(h, 'About'));
  });

  it('taps the last of two identical controls at the same place when the read that picked it came right after an action', async () => {
    const h = harness({ transition: 500 });
    const continueAt = (hittable: boolean): NodeFixture => ({ hittable, depth: 1, role: 'button', label: 'Continue', identifier: 'go', rect: { x: 0, y: 700, width: 390, height: 44 } });
    h.fake.respond('snapshot', () => settingsWith(continueAt(false), continueAt(true)));
    await openHandle(h);
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const { root } = await h.handle.observe!({}, operation());
    const last = [...walk(root)].findLast((node) => node.name === 'Continue');
    if (last === undefined) throw new Error('no Continue control');

    await h.handle.perform!(last.ref, { kind: 'tap' }, test());

    expect(h.fake.tapped()).toEqual(['Back', 'Continue']);
  });

  it('taps the first of two identical controls at the same place when a node before them left the screen after the read that picked it', async () => {
    const h = harness({ transition: 500 });
    const banner: NodeFixture = { depth: 1, role: 'text', label: 'Saved', rect: { x: 0, y: 650, width: 390, height: 20 } };
    const continueAt = (hittable: boolean): NodeFixture => ({ hittable, depth: 1, role: 'button', label: 'Continue', identifier: 'go', rect: { x: 0, y: 700, width: 390, height: 44 } });
    h.fake.respond('snapshot', () => settingsWith(banner, continueAt(true), continueAt(false)));
    await openHandle(h);
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const { root } = await h.handle.observe!({}, operation());
    const first = [...walk(root)].find((node) => node.name === 'Continue');
    if (first === undefined) throw new Error('no Continue control');
    h.fake.respond('snapshot', () => settingsWith(continueAt(true), continueAt(false)));

    await h.handle.perform!(first.ref, { kind: 'tap' }, test());

    expect(h.fake.tapped()).toEqual(['Back', 'Continue']);
  });

  it('taps the last of two identical controls at the same place when a node before them left the screen after the read that picked it', async () => {
    const h = harness({ transition: 500 });
    const banner: NodeFixture = { depth: 1, role: 'text', label: 'Saved', rect: { x: 0, y: 650, width: 390, height: 20 } };
    const continueAt = (hittable: boolean): NodeFixture => ({ hittable, depth: 1, role: 'button', label: 'Continue', identifier: 'go', rect: { x: 0, y: 700, width: 390, height: 44 } });
    h.fake.respond('snapshot', () => settingsWith(banner, continueAt(false), continueAt(true)));
    await openHandle(h);
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const { root } = await h.handle.observe!({}, operation());
    const last = [...walk(root)].findLast((node) => node.name === 'Continue');
    if (last === undefined) throw new Error('no Continue control');
    h.fake.respond('snapshot', () => settingsWith(continueAt(false), continueAt(true)));

    await h.handle.perform!(last.ref, { kind: 'tap' }, test());

    expect(h.fake.tapped()).toEqual(['Back', 'Continue']);
  });

  it('taps the first nearest of identical controls at the same place when one of them left the screen after the read that picked the second', async () => {
    const h = harness({ transition: 500 });
    const continueAt = (hittable: boolean): NodeFixture => ({ hittable, depth: 1, role: 'button', label: 'Continue', identifier: 'go', rect: { x: 0, y: 700, width: 390, height: 44 } });
    h.fake.respond('snapshot', () => settingsWith(continueAt(false), continueAt(true), continueAt(false)));
    await openHandle(h);
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const { root } = await h.handle.observe!({}, operation());
    const second = [...walk(root)].filter((node) => node.name === 'Continue')[1];
    if (second === undefined) throw new Error('no second Continue control');
    h.fake.respond('snapshot', () => settingsWith(continueAt(true), continueAt(false)));

    await h.handle.perform!(second.ref, { kind: 'tap' }, test());

    expect(h.fake.tapped()).toEqual(['Back', 'Continue']);
  });

  it('taps the first nearest of identical controls when one of them changed its name after the read that picked the middle one', async () => {
    const h = harness({ transition: 500 });
    const buttonAt = (label: string, y: number): NodeFixture => ({ depth: 1, role: 'button', label, identifier: 'go', rect: { x: 0, y, width: 390, height: 44 } });
    h.fake.respond('snapshot', () => settingsWith(buttonAt('Continue', 20), buttonAt('Continue', 300), buttonAt('Continue', 500)));
    await openHandle(h);
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const { root } = await h.handle.observe!({}, operation());
    const middle = [...walk(root)].filter((node) => node.name === 'Continue')[1];
    if (middle === undefined) throw new Error('no middle Continue control');
    h.fake.respond('snapshot', () => settingsWith(buttonAt('Done', 20), buttonAt('Continue', 250), buttonAt('Continue', 350)));

    await h.handle.perform!(middle.ref, { kind: 'tap' }, test());

    expect(h.fake.lastArgs('tap')).toMatchObject({ point: { x: 195, y: 272 }, target: { label: 'Continue' } });
  });

  it('acts at once when only text changed with the last action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) => node.role === 'StaticText' && node.label === 'General' ? { ...node, label: 'General 10', rect: { x: 0, y: 47, width: 120, height: 44 } } : node),
    }));
    await sleep(100);

    await tapsAtOnce(h, await observed(h, 'About'));
  });

  it('sends nothing when the action\'s timeout cannot fit the wait for a changed screen', async () => {
    const h = harness({ transition: 160 });
    await openHandle(h);
    await sleep(200);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    h.fake.respond('snapshot', () => settingsWith(SHEET_BUTTON));
    const about = await observed(h, 'About');
    const presses = h.fake.of('tap').length;

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 20 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(h.fake.of('tap')).toHaveLength(presses);
  });

  it('taps the first control after an Android launch once two reads agree on the screen', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    const ys = [500, 400, 300, 200, 120];
    h.fake.respond('snapshot', () => {
      const y = ys.length > 1 ? ys.shift() : ys[0];
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.role === 'Cell' && node.label === 'About' ? { ...node, rect: { x: 0, y, width: 390, height: 44 } } : node) };
    });
    await openHandle(h);
    const startedAt = Date.now();

    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());

    expect(h.fake.lastArgs('tap')).toMatchObject({ point: { y: 142 }, target: { label: 'About' } });
    expect(Date.now() - startedAt).toBe(200);
    const reads = h.fake.of('snapshot').length;
    await tapsAtOnce(h, await observed(h, 'About'));
    expect(h.fake.of('snapshot')).toHaveLength(reads + 1);
  });

  it('taps the first control after an Android launch on its latest finished read when the screen does not rest within 2 seconds of the check\'s start', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    let y = 120;
    h.fake.respond('snapshot', async () => {
      await sleep(300);
      y += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => node.role === 'Cell' && node.label === 'About' ? { ...node, rect: { x: 0, y, width: 390, height: 44 } } : node) };
    });
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - startedAt).toBe(2_100);
    expect(h.fake.lastArgs('tap')).toMatchObject({ point: { y: y + 22 }, target: { label: 'About' } });
  });

  it('reads an Android screen again after a launch when its first read took most of the 2 seconds', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const ys = [500, 120, 120];
    h.fake.respond('snapshot', async () => {
      const y = ys.shift() ?? 120;
      if (y === 500) await sleep(1_900);
      return aboutAt(y);
    });
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - startedAt).toBe(100);
    expect(h.fake.lastArgs('tap')).toMatchObject({ point: { y: 142 }, target: { label: 'About' } });
  });

  it('sends nothing when the action\'s timeout ends before the 2 seconds an Android screen gets to rest after a launch', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    let y = 120;
    h.fake.respond('snapshot', async () => {
      await sleep(300);
      y += 1;
      return aboutAt(y);
    });
    await openHandle(h);
    const about = await observed(h, 'About');

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 1_800 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(h.fake.methods()).not.toContain('tap');
  });

  it('fails the first tap after an Android launch at once, with nothing sent, when its timeout cannot fit the check that the screen rests', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    h.fake.respond('snapshot', async () => {
      await sleep(300);
      return SETTINGS_SNAPSHOT;
    });
    await openHandle(h);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), timeoutMs: 350 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(Date.now() - startedAt).toBe(0);
    expect(h.fake.methods()).not.toContain('tap');
  });

  function aboutAt(y: number, changes: Record<string, unknown> = {}) {
    return {
      ...SETTINGS_SNAPSHOT,
      ...changes,
      nodes: SETTINGS_NODES.map((node) => node.role === 'Cell' && node.label === 'About' ? { ...node, rect: { x: 0, y, width: 390, height: 44 } } : node),
    };
  }

  it('sends nothing when the action\'s timeout runs out before an Android screen rests after a launch', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    let y = 120;
    h.fake.respond('snapshot', () => {
      y += 1;
      return aboutAt(y);
    });
    await openHandle(h);

    await expect(h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, { ...test(), timeoutMs: 500 }))
      .rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });

    expect(h.fake.methods()).not.toContain('tap');
  });

  it('still waits for the Android screen to rest when the first tap after a launch is tried again', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    let captures = 0;
    h.fake.respond('snapshot', () => {
      captures += 1;
      return captures === 3 ? { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.filter((node) => node.role !== 'Cell' || node.label !== 'About') } : SETTINGS_SNAPSHOT;
    });
    await openHandle(h);
    await expect(h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    const about = await observed(h, 'About');
    const startedAt = Date.now();
    const reads = captures;

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - startedAt).toBe(50);
    expect(captures).toBe(reads + 1);
    expect(h.fake.tapped().at(-1)).toBe('About');
  });

  it('taps a text row after an Android launch only once the row itself stops moving', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    const ys = [500, 400, 300, 200, 120];
    h.fake.respond('snapshot', () => {
      const y = ys.length > 1 ? ys.shift() : ys[0];
      return {
        ...SETTINGS_SNAPSHOT,
        nodes: [
          { depth: 0, role: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
          { depth: 1, role: 'android.widget.TextView', label: 'Inbox', rect: { x: 0, y, width: 390, height: 44 } },
        ],
      };
    });
    await openHandle(h);

    await h.handle.perform!((await observed(h, 'Inbox')).ref, { kind: 'tap' }, test());

    expect(h.fake.lastArgs('tap')).toMatchObject({ point: { y: 142 }, target: { label: 'Inbox' } });
  });

  it('taps at once after a waited tap once the screen came to rest', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const sheet = (y: number) => settingsWith({ ...SHEET_BUTTON, role: 'android.widget.Button', rect: { x: 0, y, width: 390, height: 44 } });
    h.fake.respond('snapshot', () => sheet(2000));
    const about = await observed(h, 'About');
    h.fake.respond('snapshot', () => sheet(600));
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    await sleep(100);

    await tapsAtOnce(h, await observed(h, 'About'));
  });

  it('waits before a tap after an alert closed when nothing read the screen in between', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, test());
    await sleep(150);
    await contextOn(h.handle).alert('dismiss');
    const dismissedAt = Date.now();

    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());

    expect(Date.now() - dismissedAt).toBe(120);
  });

  it('acts at once with the keyboard up when only its keys changed', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    const keyboard = (keyWidth: number) => settingsWith(
      { depth: 1, role: 'keyboard', onKeyboard: true, rect: { x: 0, y: 583, width: 390, height: 261 } },
      { depth: 2, role: 'key', label: '1', onKeyboard: true, rect: { x: 0, y: 640, width: keyWidth, height: 44 } },
      { depth: 1, role: 'other', identifier: 'SystemInputAssistantView', onKeyboard: true, rect: { x: 0, y: 540, width: 390, height: keyWidth === 39 ? 44 : 0 } },
    );
    h.fake.respond('snapshot', () => keyboard(39));
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Search')).ref, { kind: 'tap' }, test());
    h.fake.respond('snapshot', () => keyboard(130));
    await sleep(100);

    await tapsAtOnce(h, await observed(h, 'About'));
  });

  it.each(['fill', 'clear'] as const)('waits before a %s on a field that stayed in place when the last action added controls', async (kind) => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();
    h.fake.respond('snapshot', () => settingsWith(SHEET_BUTTON));

    await h.handle.perform!((await observed(h, 'Search')).ref, kind === 'fill' ? { kind, value: 'wifi', sensitive: false } : { kind }, test());

    expect(Date.now() - tappedAt).toBe(120);
    expect(h.fake.lastArgs('fill')).toMatchObject({ target: { label: 'Search' }, text: kind === 'fill' ? 'wifi' : '' });
  });

  it('runs no launch check on iOS, so with no transition budget the first tap after a launch reads nothing', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const about = await observed(h, 'About');
    const reads = h.fake.of('snapshot').length;

    await tapsAtOnce(h, about);

    expect(h.fake.of('snapshot')).toHaveLength(reads);
  });

  it('holds the first tap after an Android launch past the transition budget, until the screen reads as resting', async () => {
    const h = harness({ platform: 'android', transition: 120 });
    await openHandle(h);
    await sleep(100);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - startedAt).toBe(70);
  });

  it('reads the screen 100 ms after a tap before tapping the same control again when nothing read it in between', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    const about = await observed(h, 'About');
    await h.handle.perform!(about.ref, { kind: 'tap' }, test());
    const tappedAt = Date.now();

    await h.handle.perform!(about.ref, { kind: 'tap' }, test());

    expect(Date.now() - tappedAt).toBe(100);
    expect(h.fake.calls.filter((call) => call.method === 'tap')).toHaveLength(2);
  });

  it('acts at once on a control located before the newest read when the screen\'s layout did not change', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    await sleep(100);
    const [about] = await h.handle.locate!(testIdQuery('ABOUT'), operation());
    await h.handle.locate!(testIdQuery('BackButton'), operation());
    if (about === undefined) throw new Error('About cell not located');

    await tapsAtOnce(h, about);
  });

  it('skips the Android launch check when the first action after a launch is a fill, and for the tap after it', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const reads = () => h.fake.of('snapshot').length;
    const search = await observed(h, 'Search');
    const beforeFill = reads();
    await h.handle.perform!(search.ref, { kind: 'fill', value: 'wifi', sensitive: false }, test());
    expect(reads()).toBe(beforeFill + 1);

    await tapsAtOnce(h, await observed(h, 'About'));
  });

  it('does not count a toggle already in the wanted state as an action', async () => {
    const h = harness({ transition: 120 });
    await openHandle(h);
    await sleep(150);
    await h.handle.perform!((await observed(h, 'Airplane Mode')).ref, { kind: 'uncheck' }, test());
    expect(h.fake.of('tap')).toHaveLength(0);
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { depth: 1, role: 'button', label: 'Save', rect: { x: 0, y: 600, width: 390, height: 44 } },
      ],
    }));
    await tapsAtOnce(h, await observed(h, 'Save'));
  });
});

describe('a covered target', () => {
  const test = (timeoutMs = 1_000): EngineCall => ({ ...operation(), origin: 'test', timeoutMs });

  const COVER = /node \S+ is covered where a tap would land, or scrolled out of view\. Nothing was sent\.$/;
  const COVERED = { code: 'NOT_ACTIONABLE', retryable: false, message: expect.stringMatching(COVER) };

  function covering(label: string, nodes: readonly NodeFixture[] = SETTINGS_NODES): readonly NodeFixture[] {
    return nodes.map((node) => (node.label === label ? { ...node, hittable: false } : node));
  }

  function coveredFor(h: Harness, label: string, reads: number, nodes: readonly NodeFixture[] = SETTINGS_NODES): void {
    let taken = 0;
    h.fake.respond('snapshot', () => {
      taken += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: taken <= reads ? covering(label, nodes) : nodes };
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

  it('fails a tap that stays covered with NOT_ACTIONABLE once its budget runs out, and sends nothing', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
    const about = await located(h, ABOUT);
    const startedAt = Date.now();
    const before = h.fake.calls.length;

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject(COVERED);

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(1_000);
    expect(new Set(h.fake.methods(before))).toEqual(new Set(['snapshot']));
  });

  it('names the keyboard when it is what covers the target', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: covering('About'),
      keyboard: { state: 'visible', frame: { x: 0, y: 0, width: 5_000, height: 5_000 } },
    }));
    const about = await located(h, ABOUT);

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/under the soft keyboard; dismiss it first with screen\.keyboard\.dismiss\(\)\. Nothing was sent\.$/),
    });
  });

  it('fails with the cover when the budget runs out during a retry\'s capture', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
    const about = await located(h, ABOUT);
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
    h.fake.respond('snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 3_000)));
    const before = h.fake.calls.length;

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject(COVERED);

    expect(h.fake.steps(before)).toEqual(['snapshot']);
  });

  it('names the cover in the error when a retried tap goes out and the timeout cuts it', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', 1);
    const about = await located(h, ABOUT);
    h.fake.respond('tap', () => new Promise((_resolve, reject) => setTimeout(() => reject(new Refusal('TIMEOUT', 'no answer', { delivered: true })), 2_000)));
    const controller = new AbortController();
    setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its 1000ms budget', { retryable: false })), 1_000);

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), signal: controller.signal })).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      message: expect.stringMatching(new RegExp(`^tap timed out before the device answered; its input may have been dispatched\\. Earlier tries were refused: ${COVER.source}`)),
    });

    expect(h.fake.of('tap')).toHaveLength(1);
  });

  it.each([
    ['cannot read the app', 2, 325, 1_000],
    ['cannot read the app while the retry waits for the screen to stop moving', 3, 800, 1_800],
  ])('keeps retrying a covered tap through a slow Android capture that %s', async (_capture, failing, delayMs, timeoutMs) => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const shown = (covered: boolean) => ({ ...ANDROID_ID_SNAPSHOT, nodes: covered ? covering('Greet', ANDROID_ID_NODES) : ANDROID_ID_NODES });
    h.fake.respond('snapshot', () => shown(true));
    const greet = await located(h, testIdQuery('greet'));
    let captures = 0;
    let failedAt = Number.POSITIVE_INFINITY;
    h.fake.respond('snapshot', () => {
      captures += 1;
      if (captures !== failing) return shown(captures === 1);
      return new Promise((_resolve, reject) => setTimeout(() => {
        failedAt = Date.now();
        reject(unreadable());
      }, delayMs));
    });
    let tappedAt = 0;
    h.fake.respond('tap', () => {
      tappedAt = Date.now();
    });

    await h.handle.perform!(greet.ref, { kind: 'tap' }, test(timeoutMs));

    expect(h.fake.of('tap')).toHaveLength(1);
    expect(tappedAt).toBeGreaterThan(failedAt);
  });

  it('stops retrying a covered tap when another try as slow as the last cannot fit its budget', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
    const about = await located(h, ABOUT);
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
    h.fake.respond('snapshot', () => new Promise((resolve) => setTimeout(() => resolve({ ...SETTINGS_SNAPSHOT, nodes: covering('About') }), 400)));
    const startedAt = Date.now();
    const before = h.fake.calls.length;

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject(COVERED);

    expect(Date.now() - startedAt).toBe(500);
    expect(h.fake.steps(before)).toEqual(['snapshot']);
  });

  it.each([
    ['tap', 'About', ABOUT, { kind: 'tap' }],
    ['fill', 'Search', SEARCH, { kind: 'fill', value: 'blue', sensitive: false }],
  ] as const)('retries a covered %s right after another action when the first try spent its time waiting for the screen to settle', async (method, label, locator, action) => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.filter((node) => node.label !== label) }));
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    coveredFor(h, label, 3);
    const control = await located(h, locator);
    const before = h.fake.calls.length;
    const startedAt = Date.now();

    await h.handle.perform!(control.ref, action, test());

    expect(Date.now() - startedAt).toBe(600);
    expect(h.fake.steps(before)).toEqual(['snapshot', 'snapshot', 'snapshot', method]);
  });

  it('waits out the transition before retrying a covered tap when the screen changed while the tap waited, without counting the wait against the next try', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    await sleep(600);
    await h.handle.perform!((await observed(h, 'Back')).ref, { kind: 'tap' }, test());
    const startedAt = Date.now();
    h.fake.respond('snapshot', () => {
      const elapsed = Date.now() - startedAt;
      const nodes = elapsed <= 100 ? SETTINGS_NODES : SETTINGS_NODES.filter((node) => node.label !== 'Search');
      return { ...SETTINGS_SNAPSHOT, nodes: elapsed <= 500 ? covering('About', nodes) : nodes };
    });
    const about = await located(h, ABOUT);

    await h.handle.perform!(about.ref, { kind: 'tap' }, test(700));

    expect(Date.now() - startedAt).toBe(600);
    expect(h.fake.tapped()).toEqual(['Back', 'About']);
  });

  it.each([
    ['stops moving, without counting the wait against the next try', 900, 150, 800, 1_100],
    ['is still moving when the swipe\'s 2-second check ends', 500, Infinity, 3_000, 1_900],
  ] as const)('retries a covered tap after a swipe once a target that started moving %s', async (_when, coveredUntil, settlesAt, timeoutMs, tappedAt) => {
    const h = harness();
    await openHandle(h);
    await h.handle.perform!((await screenRootOf(h)).ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    const swipedAt = Date.now();
    await sleep(400);
    h.fake.respond('snapshot', () => {
      const elapsed = Date.now() - swipedAt;
      const y = Math.min(120 + Math.max(0, elapsed - 500) / 10, settlesAt);
      const nodes = SETTINGS_NODES.map((node) => (node.label === 'About' ? { ...node, rect: { ...node.rect!, y } } : node));
      return { ...SETTINGS_SNAPSHOT, nodes: elapsed <= coveredUntil ? covering('About', nodes) : nodes };
    });
    const about = await located(h, ABOUT);

    await h.handle.perform!(about.ref, { kind: 'tap' }, test(timeoutMs));

    expect(Date.now() - swipedAt).toBe(tappedAt);
    expect(h.fake.tapped()).toEqual(['About']);
  });

  it.each([
    ['starts moving while the retry waits out the transition', (ms: number) => {
      if (ms < 250) return 210;
      if (ms < 700) return 230;
      return Math.min(230 + 10 * Math.floor((ms - 600) / 100), 260);
    }, 1_000],
    ['moves and stops while the retry waits for it to stop, before the transition ends', (ms: number) => (ms < 350 ? 210 : 230), 800],
  ] as const)('retries a covered tap after a swipe only once the screen settled when the target %s', async (_when, topAt, tappedAt) => {
    const h = harness({ transition: 800 });
    await openHandle(h);
    let swipedAt: number | undefined;
    h.fake.respond('snapshot', () => {
      const elapsed = swipedAt === undefined ? 0 : Date.now() - swipedAt;
      const nodes = SETTINGS_NODES.map((node) => (node.label === 'About' ? { ...node, rect: { ...node.rect!, y: topAt(elapsed) } } : node));
      return { ...SETTINGS_SNAPSHOT, nodes: elapsed <= 200 ? covering('About', nodes) : nodes };
    });
    await h.handle.perform!((await screenRootOf(h)).ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test(2_000));
    swipedAt = Date.now();
    const about = await located(h, ABOUT);

    await h.handle.perform!(about.ref, { kind: 'tap' }, test(2_000));

    expect(Date.now() - swipedAt).toBe(tappedAt);
    expect(h.fake.tapped()).toEqual(['About']);
  });

  it('does not count a covered toggle that reached the wanted state while it waited as an action', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    await sleep(600);
    let captures = 0;
    h.fake.respond('snapshot', () => {
      captures += 1;
      const withoutSearch = SETTINGS_NODES.filter((node) => node.label !== 'Search');
      const turnedOn = withoutSearch.map((node) => (node.label === 'Airplane Mode' ? { ...node, value: '1' } : node));
      const nodes = [covering('Airplane Mode', withoutSearch), turnedOn][captures - 1] ?? SETTINGS_NODES;
      return { ...SETTINGS_SNAPSHOT, nodes };
    });
    const toggle = await located(h, { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: 'Airplane Mode', exact: true } } });
    await h.handle.perform!(toggle.ref, { kind: 'check' }, test());
    const search = await observed(h, 'Search');
    const startedAt = Date.now();

    await h.handle.perform!(search.ref, { kind: 'tap' }, test());

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.tapped()).toEqual(['Search']);
  });

  it.each([
    ['check', 'Airplane Mode', { value: '0' }, { value: '1' }],
    ['focus', 'Search', { focused: false }, { focused: true }],
  ] as const)('sends no %s when a covered retry\'s capture shows the requested state with too little time left for a press', async (kind, label, from, to) => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const screen = (change: typeof from | typeof to) => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.label === label ? { ...node, ...change } : node)) });
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: covering(label, screen(from).nodes) }));
    const control = await located(h, { kind: 'query', query: { kind: 'label', value: { kind: 'string', value: label, exact: true } } });
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
    h.fake.respond('snapshot', () => new Promise((resolve) => setTimeout(() => resolve(screen(to)), 850)));

    await h.handle.perform!(control.ref, { kind }, test());

    expect(h.fake.methods()).not.toContain('tap');
  });

  it('does not tap again when a covered tap\'s retry may have sent input', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', 1);
    const about = await located(h, ABOUT);
    h.fake.respond('tap', () => {
      throw new Refusal('ELEMENT_NOT_ACTIONABLE', 'another element took the tap', { delivered: true });
    });

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });

    expect(h.fake.of('tap')).toHaveLength(1);
  });

  it('fails the agent\'s own tap on a covered control its locator found at once', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
    const about = await located(h, ABOUT);
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), origin: 'agent' })).rejects.toMatchObject(COVERED);

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods()).not.toContain('tap');
  });

  it('sends no long press when the cover went away too late for its hold to fit the timeout', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
    const about = await located(h, ABOUT);
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow capture, driven by the fake timers
    h.fake.respond('snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 500)));
    const before = h.fake.calls.length;

    await expect(h.handle.perform!(about.ref, { kind: 'longPress', durationMs: 500 }, test())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/^longPress needs more than 500 ms, .*Raise the timeout\.$/),
    });

    expect(h.fake.steps(before)).toEqual(['snapshot']);
  });

  it('does not wait out the transition after a retried tap on a control the screen showed right before the tap landed', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    await sleep(600);
    let captures = 0;
    h.fake.respond('snapshot', () => {
      captures += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: captures === 1 ? covering('About', SETTINGS_NODES.filter((node) => node.label !== 'Search')) : SETTINGS_NODES };
    });
    await h.handle.perform!((await located(h, ABOUT)).ref, { kind: 'tap' }, test());
    const search = await observed(h, 'Search');
    const startedAt = Date.now();

    await h.handle.perform!(search.ref, { kind: 'tap' }, test());

    expect(Date.now() - startedAt).toBe(100);
  });

  it('sends the key after a retried focus tap went out, even when the tap took the time a covered retry keeps for its first send', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'Search', 1);
    const search = await located(h, SEARCH);
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake modeling a slow focus tap, driven by the fake timers
    h.fake.respond('tap', () => new Promise((resolve) => setTimeout(resolve, 700)));

    await h.handle.perform!(search.ref, { kind: 'press', key: 'a' }, test());

    expect(h.fake.steps().slice(-3)).toEqual(['tap', 'snapshot', 'typeText']);
  });

  it('does not press a key into an editable combobox that became a picker while it was covered, when the locator resolves it again', async () => {
    const h = harness({ platform: 'android', transition: 0, bundleId: ANDROID_APP_PACKAGE });
    const city: NodeFixture = { depth: 1, role: 'android.widget.Spinner', identifier: `${ANDROID_APP_PACKAGE}:id/city`, label: 'City', editable: true, rect: { x: 0, y: 300, width: 390, height: 44 } };
    let pressedAt = Number.POSITIVE_INFINITY;
    h.fake.respond('snapshot', () => ({
      ...ANDROID_ID_SNAPSHOT,
      nodes: [
        ANDROID_ID_NODES[0]!,
        { depth: 1, role: 'android.widget.EditText', identifier: `${ANDROID_APP_PACKAGE}:id/name`, label: 'Name', focused: true, rect: { x: 0, y: 200, width: 390, height: 44 } },
        Date.now() - pressedAt >= 150 ? { ...city, editable: false } : { ...city, hittable: false },
      ],
    }));
    await using context = await launch(h.engine);
    await context.app.open();

    pressedAt = Date.now();
    await expect(context.screen.getByTestId('city').press('x')).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('stopped taking keys while it waited for its cover to go, so the key would reach whichever field has focus; nothing was sent'),
    });

    expect(h.fake.sent().map(([method]) => method)).toEqual(['openApp']);
  });

  it('lets the locator resolve a covered tap again when its retry found the element gone', async () => {
    const h = harness({ transition: 0 });
    let presses = 0;
    h.fake.respond('tap', () => {
      presses += 1;
      if (presses === 1) throw new Refusal('ELEMENT_NOT_FOUND', 'no element matches the target');
    });
    await using context = await launch(h.engine);
    await context.app.open();
    coveredFor(h, 'About', 1);

    await context.screen.getByTestId('ABOUT').tap();

    expect(presses).toBe(2);
  });

  it('reports a covered tap cancelled during its pause as CANCELLED', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
    const about = await located(h, ABOUT);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });

    expect(Date.now() - startedAt).toBe(50);
    expect(h.fake.methods()).not.toContain('tap');
  });

  it('keeps a covered tap in flight through its pauses until its last try ends', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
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
    coveredFor(h, 'About', Infinity);
    const about = await located(h, ABOUT);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its 1000ms budget', { retryable: false })), 50);
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...test(), signal: controller.signal })).rejects.toMatchObject(COVERED);

    expect(Date.now() - startedAt).toBe(50);
    expect(h.fake.methods()).not.toContain('tap');
  });

  const ROWS: readonly NodeFixture[] = [
    { depth: 0, role: 'application', label: 'Settings', rect: { x: 0, y: 0, width: 390, height: 844 } },
    { depth: 1, role: 'cell', label: 'Row A', identifier: 'row-a', rect: { x: 0, y: 100, width: 390, height: 60 } },
    { depth: 2, role: 'button', label: 'Delete', rect: { x: 300, y: 110, width: 80, height: 40 } },
    { depth: 1, role: 'cell', label: 'Row B', identifier: 'row-b', rect: { x: 0, y: 200, width: 390, height: 60 } },
    { depth: 2, role: 'button', label: 'Delete', rect: { x: 300, y: 210, width: 80, height: 40 } },
  ];
  const deleteIn = (row: string): LocatorExpression => ({
    kind: 'query',
    scope: testIdQuery(row),
    query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Delete', exact: true } },
  });

  it('does not tap a look-alike in another row when the covered row goes away', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'Delete', Infinity, ROWS);
    const [rowA] = await h.handle.locate!(deleteIn('row-a'), operation());
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: ROWS.filter((_node, index) => index !== 1 && index !== 2) }));

    await expect(h.handle.perform!(rowA!.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
      message: expect.stringMatching(/^node \S+ changed while the action waited for its cover to go; re-resolve$/),
    });

    expect(h.fake.methods()).not.toContain('tap');
  });

  it('does not fill a covered field that became secure while it waited', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const search = await located(h, SEARCH);
    let captures = 0;
    h.fake.respond('snapshot', () => {
      captures += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: covering('Search').map((node) => (captures > 1 && node.label === 'Search' ? { ...node, secure: true } : node)) };
    });

    await expect(h.handle.perform!(search.ref, { kind: 'fill', value: 'blue', sensitive: false }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods()).not.toContain('fill');
  });

  it('does not tap a covered button again after its test id moved to a switch', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'Back', Infinity);
    const back = await located(h, testIdQuery('BackButton'));
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.map((node) => (node.identifier === 'BackButton' ? { ...node, role: 'switch', value: '0' } : node)) }));

    await expect(h.handle.perform!(back.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods()).not.toContain('tap');
  });

  it('fails a covered node from an observation at once, as a step replayed from the cache', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
    const about = await observed(h, 'About');
    const startedAt = Date.now();

    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, test())).rejects.toMatchObject(COVERED);

    expect(Date.now()).toBe(startedAt);
    expect(h.fake.methods()).not.toContain('tap');
  });

  it('taps the first of several look-alikes again by its locator once its cover is gone, after a look-alike took its place', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'Delete', Infinity, ROWS);
    const deletes: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Delete', exact: true } } };
    const button = await located(h, { kind: 'index', source: deletes, index: 'first' });
    const tops = [0, 400, 410, 100, 110];
    const swapped = ROWS.map((node, index) => ({ ...node, rect: { ...node.rect!, y: tops[index]! } }));
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: swapped }));

    await h.handle.perform!(button.ref, { kind: 'tap' }, test());

    expect(h.fake.of('tap')).toMatchObject([{ point: { x: 340, y: 430 } }]);
  });

  it('fails a covered tap as stale when its locator matches more than one node after the cover', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
    coveredFor(h, 'Delete', Infinity, ROWS.slice(0, 4));
    const button = await located(h, { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Delete', exact: true } } });
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: ROWS }));

    await expect(h.handle.perform!(button.ref, { kind: 'tap' }, test())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });

    expect(h.fake.methods()).not.toContain('tap');
  });

  it.each([
    ['stop moving after a swipe', 0, async (h: Harness) => {
      await h.handle.perform!((await screenRootOf(h)).ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, test());
    }, 4],
    ['finish its transition after a tap', 500, async (h: Harness) => {
      await sleep(600);
      await h.handle.perform!((await observed(h, 'Row A')).ref, { kind: 'tap' }, test());
    }, 3],
  ] as const)('fails a covered tap as stale when its locator matches more than one node while it waits for the screen to %s', async (_wait, transition, prepare, shownOnRetry) => {
    const h = harness({ transition });
    await openHandle(h);
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: ROWS.slice(0, 4) }));
    await prepare(h);
    const taps = h.fake.of('tap').length;
    let captures = 0;
    h.fake.respond('snapshot', () => {
      captures += 1;
      if (captures <= 2) return { ...SETTINGS_SNAPSHOT, nodes: covering('Delete', ROWS.slice(0, 4)) };
      return { ...SETTINGS_SNAPSHOT, nodes: captures === 3 ? ROWS.slice(0, shownOnRetry) : ROWS };
    });
    const button = await located(h, { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Delete', exact: true } } });

    await expect(h.handle.perform!(button.ref, { kind: 'tap' }, test())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
      message: expect.stringMatching(/^node \S+ changed while the action waited for its cover to go; re-resolve$/),
    });

    expect(h.fake.of('tap')).toHaveLength(taps);
  });

  it('reports a covered drag whose drop target went away as stale', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', Infinity);
    const about = await located(h, ABOUT);
    const back = await located(h, testIdQuery('BackButton'));
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES.filter((node) => node.label !== 'Back') }));

    await expect(h.handle.perform!(about.ref, { kind: 'dragTo', target: back.ref }, test())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
      message: expect.stringMatching(/^node \S+ changed while the action waited for its cover to go; re-resolve$/),
    });

    expect(h.fake.methods()).not.toContain('drag');
  });

  it('drags to the drop target where the retry\'s capture shows it', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    coveredFor(h, 'About', 2);
    const about = await located(h, ABOUT);
    const back = await located(h, testIdQuery('BackButton'));
    const moved = SETTINGS_NODES.map((node) => (node.label === 'Back' ? { ...node, rect: { x: 0, y: 600, width: 390, height: 44 } } : node));
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: moved }));

    await h.handle.perform!(about.ref, { kind: 'dragTo', target: back.ref }, test(2_000));

    expect(h.fake.of('drag')).toMatchObject([{ from: { x: 195, y: 142 }, to: { x: 195, y: 622 } }]);
  });
});
