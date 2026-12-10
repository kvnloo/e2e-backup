import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import {
  defineEngine,
  EngineError,
  FIRST_SCREEN,
  isEngineHandle,
  LOCATOR_ACTION_KINDS,
  parseKey,
  type Engine,
  type EngineApp,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineSessionHandle,
  type EngineSnapshot,
  type EngineWorker,
  type LocatorExpression,
  type SemanticNode,
} from '@e2e-dev/core/lib/engine/index';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { openEngineSession } from '../helpers/engine-session.ts';
import { idleStart, startWith, stubEngine } from '../helpers/fake-engine.ts';

const OP: EngineCall = {
  signal: new AbortController().signal,
  timeoutMs: 1_000,
  origin: 'test',
};

const node = (id: string, name: string): SemanticNode => ({
  ref: { id, revision: '' },
  role: 'button',
  name,
});

/** The engine body these tests declare. */
type ToyEngine = Engine<undefined, string, object>;

/** What a toy handle declares beside its `dispose`. */
type ToyHandle = Omit<EngineSessionHandle, 'dispose'>;

/** An expression for `locate`; the toy engines ignore it. */
const ROWS: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'row', exact: true } } };

const APP: EngineApp = { declared: {} };

/** An engine that starts a worker whose handles declare nothing. */
function bareEngine(extra: Partial<ToyEngine> = {}): ToyEngine {
  return { name: 'toy', version: '1.0.0', platform: 'toy', start: idleStart, ...extra };
}

/** A handle that observes two buttons, with `extra` beside it. */
function observingHandle(extra: ToyHandle = {}): ToyHandle {
  return { observe: async () => snapshot([node('n1', 'Save'), node('n2', 'Cancel')]), ...extra };
}

/** A session over a handle with `members`, its worker started for it alone. */
function sessionOver(members: ToyHandle, engine: Partial<ToyEngine> = {}) {
  return openEngineSession(defineEngine(bareEngine({ start: startWith(members), ...engine })), { targetName: 'toy-target' });
}

describe('defineEngine', () => {
  it('brands and freezes the static engine', () => {
    const engine = defineEngine(bareEngine());
    expect(isEngineHandle(engine)).toBe(true);
    expect(Object.isFrozen(engine)).toBe(true);
    expect(engine).not.toHaveProperty('capabilities');
  });

  it('opens handles that declare nothing but dispose when the engine has no start', async () => {
    const session = await openEngineSession(defineEngine({ name: 'empty', version: '1.0.0', platform: 'none' }));
    await expect(session.observe(OP)).rejects.toThrow(/observation/);
    expect(() => defineEngine(bareEngine({ start: 'yes' as never }))).toThrow(/start must be a function/);
  });

  it.each([
    ['app', { url: 'https://example.test' }],
    ['session', { open: async () => undefined }],
    ['state', { capture: async () => ({}), restore: async () => undefined }],
    ['members', { context: () => ({}) }],
    ['fixtures', { device: () => ({}) }],
    ['secrets', []],
    ['workers', 2],
    ['sibling', () => undefined],
    ['validateApp', () => undefined],
    ['init', async () => undefined],
    ['startAttempt', async () => undefined],
    ['endAttempt', async () => undefined],
    ['finish', async () => undefined],
    ['tapModifiers', true],
    ['fullPageScreenshots', true],
    ['grantsAllPermissions', true],
    ['launchArgumentValues', true],
    ['fileApps', true],
    ['tools', []],
  ])('refuses %s, which a v2 engine does not declare', (key, value) => {
    expect(() => defineEngine({ ...bareEngine(), [key]: value } as never)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: `engine "toy": unknown key "${key}" - tools belong on the agent or in extend().agentTools, not the engine` }),
    );
  });

  it.each(['observe', 'perform', 'actions', 'keyboard', 'storage', 'artifacts', 'extend', 'info'])('refuses %s on the engine: operations are members of the handle', (key) => {
    expect(() => defineEngine({ ...bareEngine(), [key]: async () => undefined } as never)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: `engine "toy": declares "${key}" on the engine; operations are members of the handle worker.open() returns` }),
    );
  });

  it('binds validate, doctor, prepare, and start to the spec', async () => {
    const bound: string[] = [];
    const spec: ToyEngine = bareEngine({
      validate(this: unknown) {
        if (this === spec) bound.push('validate');
      },
      async doctor(this: unknown) {
        if (this === spec) bound.push('doctor');
        return [];
      },
      async prepare(this: unknown) {
        if (this === spec) bound.push('prepare');
        return {};
      },
      async start(this: unknown) {
        if (this === spec) bound.push('start');
        return idleStart();
      },
    });
    const engine = defineEngine(spec);
    const signal = new AbortController().signal;
    engine.validate!({}, {});
    await engine.doctor!({ app: APP, projectRoot: '/project', headed: false, signal, onEvent: () => {} });
    await engine.prepare!({ runId: 'run', targetName: 'toy', app: APP, projectRoot: '/project', headed: false, maxWorkers: 1, signal, onEvent: () => {} });
    await engine.start({ app: APP, projectRoot: '/project', headed: false, signal, onEvent: () => {} });
    expect(bound).toEqual(['validate', 'doctor', 'prepare', 'start']);
    expect(() => defineEngine(bareEngine({ validate: true } as never))).toThrow('validate must be a function');
  });

  it('requires a version: provenance and the trace cache key depend on it', () => {
    expect(() => defineEngine({ ...bareEngine(), version: '' })).toThrow(/version/);
    expect(() => defineEngine({ name: 'toy' } as never)).toThrow(/version must be a non-empty string/);
  });

  it('accepts class instances for the engine and its handles: prototype methods keep their this', async () => {
    class ToyHandleBody implements EngineSessionHandle {
      /** Own state: a class body may carry fields a literal may not. */
      observed = 0;
      readonly actions = { kinds: ['tap'] } as const;
      async observe(): Promise<EngineSnapshot> {
        this.observed += 1;
        return snapshot([]);
      }
      async perform(): Promise<void> {
        this.observed += 10;
      }
      async navigate(): Promise<void> {
        this.observed += 100;
      }
      async dispose(): Promise<void> {}
    }
    const body = new ToyHandleBody();
    class Toy implements ToyEngine {
      readonly name = 'class-toy';
      readonly version = '2.0.0';
      readonly platform = 'toy';
      started = 0;
      async start(): Promise<EngineWorker> {
        this.started += 1;
        return { open: async () => body, dispose: async () => undefined };
      }
    }
    const toy = new Toy();
    const engine = defineEngine(toy);
    const session = await openEngineSession(engine);
    expect(toy.started).toBe(1);
    expect(session.actions).toEqual(new Set(['tap']));
    await session.observe(OP);
    await session.perform({ id: 'n1', revision: 'b1' }, { kind: 'tap' }, OP);
    await session.app.open('https://example.test/', OP);
    expect(body.observed).toBe(111);
  });
});

describe('parseKey', () => {
  it('rejects non-printable single code points: control, format, surrogate, separators', () => {
    for (const key of ['\n', '\u0000', '\u200b', '\ud800', '\u2028', '\u007f', 'Shift+\t']) {
      expect(parseKey(key)).toBeUndefined();
    }
    expect(parseKey('\u00e9')).toEqual({ modifiers: [], key: { kind: 'char', char: '\u00e9' } });
  });
  it('parses named keys, single characters, and modifier chords', () => {
    expect(parseKey('Enter')).toEqual({ modifiers: [], key: { kind: 'named', name: 'Enter' } });
    expect(parseKey('a')).toEqual({ modifiers: [], key: { kind: 'char', char: 'a' } });
    expect(parseKey('$')).toEqual({ modifiers: [], key: { kind: 'char', char: '$' } });
    expect(parseKey('Control+a')).toEqual({ modifiers: ['Control'], key: { kind: 'char', char: 'a' } });
    expect(parseKey('Shift+Tab')).toEqual({ modifiers: ['Shift'], key: { kind: 'named', name: 'Tab' } });
    expect(parseKey('ControlOrMeta+Shift+ArrowLeft')).toEqual({
      modifiers: ['ControlOrMeta', 'Shift'],
      key: { kind: 'named', name: 'ArrowLeft' },
    });
  });

  it('treats a trailing + as the plus character', () => {
    expect(parseKey('+')).toEqual({ modifiers: [], key: { kind: 'char', char: '+' } });
    expect(parseKey('Shift++')).toEqual({ modifiers: ['Shift'], key: { kind: 'char', char: '+' } });
  });

  it('rejects unknown names, misspelt or repeated modifiers, bare modifiers, and several characters', () => {
    for (const key of ['', 'Ctrl+a', 'Enter+Shift', 'Shift', 'Shift+Shift+a', 'ab', 'enter', 'Shift+', 'Control+Shift']) {
      expect(parseKey(key), key).toBeUndefined();
    }
  });
});

describe('createHandleSession', () => {
  it('mints revisions and stamps them onto every ref', async () => {
    const session = await sessionOver(observingHandle());
    const first = await session.observe(OP);
    const second = await session.observe(OP);
    expect(first.revision).not.toBe(second.revision);
    assert(second.kind === 'semantic');
    expect(second.tree.children?.[0]?.ref.revision).toBe(second.revision);
    expect(second.redaction).toEqual({ secureNodeCount: 0, maskedRegionCount: 0 });
  });

  it('routes every node action through perform and fails loud on undeclared members', async () => {
    const calls: string[] = [];
    const session = await sessionOver(observingHandle({
          actions: { kinds: LOCATOR_ACTION_KINDS },
          perform: async (ref, action) => void calls.push(`${action.kind}:${ref.id}`),
        }));
    await session.perform({ id: 'n1', revision: 'b1' }, { kind: 'tap' }, OP);
    await session.perform({ id: 'n1', revision: 'b1' }, { kind: 'press', key: 'Enter' }, OP);
    expect(calls).toEqual(['tap:n1', 'press:n1']);
    expect(session.actions).toEqual(new Set(LOCATOR_ACTION_KINDS));
    await expect(session.locate({ kind: 'query' } as never, OP)).rejects.toThrow(/locators/);
    expect(session.artifacts.screenshot).toBeUndefined();
    await expect(session.app.open('https://example.test/', OP)).rejects.toThrow(/navigation/);
  });

  it('refuses an undeclared action kind before it reaches the engine', async () => {
    const calls: string[] = [];
    const session = await sessionOver(observingHandle({
          actions: { kinds: ['tap'] },
          perform: async (ref, action) => void calls.push(`${action.kind}:${ref.id}`),
        }));
    expect(session.actions).toEqual(new Set(['tap']));
    await expect(session.perform({ id: 'n1', revision: 'b1' }, { kind: 'check' }, OP)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringMatching(/no engine capability for the "check" action: the handle engine toy opened does not implement it/),
    });
    await expect(session.swipe('down', undefined, OP)).rejects.toThrow(/no engine capability for swipe gestures/);
    expect(calls).toEqual([]);
  });

  it('routes a point action through performAt only for a declared pointer kind', async () => {
    const performed: string[] = [];
    const session = await sessionOver(observingHandle({
          performAt: async (point, action) => void performed.push(`${action.kind}@${point.x},${point.y}`),
          pointerActions: { kinds: ['tap', 'longPress'] },
        }));
    await session.performAt({ x: 3, y: 4 }, { kind: 'tap' }, OP);
    await session.performAt({ x: 5, y: 6 }, { kind: 'longPress', durationMs: 800 }, OP);
    await expect(session.performAt({ x: 1, y: 1 }, { kind: 'secondaryTap' }, OP)).rejects.toThrow(
      /the "secondaryTap" action at a point/,
    );
    expect(performed).toEqual(['tap@3,4', 'longPress@5,6']);
    const none = await sessionOver(observingHandle());
    await expect(none.performAt({ x: 1, y: 1 }, { kind: 'tap' }, OP)).rejects.toThrow(/point/);
  });

  it('swipes the viewport as perform(root, swipe), observing first when nothing named the root yet', async () => {
    const performed: { id: string; revision: string; kind: string; direction?: string; momentum?: string }[] = [];
    let observes = 0;
    const session = await sessionOver(observingHandle({
          observe: async () => {
            observes += 1;
            return { root: { ref: { id: 'screen', revision: '' }, role: 'root', children: [node('n1', 'Save')] }, viewport: { width: 10, height: 10 } };
          },
          actions: { kinds: ['swipe'] },
          perform: async (ref, action) =>
            void performed.push({ id: ref.id, revision: ref.revision, kind: action.kind, ...(action.kind === 'swipe' ? { direction: action.direction, ...(action.momentum === undefined ? {} : { momentum: action.momentum }) } : {}) }),
        }));
    await session.swipe('down', undefined, OP);
    expect(observes).toBe(1);
    expect(performed).toEqual([{ id: 'screen', revision: 'b1', kind: 'swipe', direction: 'down' }]);
    // A later observation names the root again; the swipe reuses it without observing.
    await session.observe(OP);
    await session.swipe('left', 'fast', OP);
    expect(observes).toBe(2);
    expect(performed[1]).toEqual({ id: 'screen', revision: 'b2', kind: 'swipe', direction: 'left', momentum: 'fast' });
  });

  it('gives a swipe on a root it already knows the whole budget, however the clock moves', async () => {
    const budgets: number[] = [];
    const session = await sessionOver(observingHandle({ actions: { kinds: ['swipe'] }, perform: async (_ref, _action, call) => void budgets.push(call.timeoutMs) }));
    await session.observe(OP);
    // No observation runs, so no time comes out of the budget: each clock read is a second later.
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1_000));
    try {
      await session.swipe('down', undefined, OP);
    } finally {
      clock.mockRestore();
    }
    expect(budgets).toEqual([OP.timeoutMs]);
  });

  it('gives the call after a read only what the read left of one budget: the tabs of an observation, and the focus or close of a tab', async () => {
    const budgets: [string, number][] = [];
    const tabs = [{ id: 's1', title: 'One', focused: true, first: true }, { id: 's2', title: 'Two', focused: false, first: false }] as const;
    // Each clock read is 100 ms later, so every call after the first starts with less of the step's budget.
    let now = Date.now();
    const session = await sessionOver(observingHandle({
        screens: {
          list: async (call) => (budgets.push(['list', call.timeoutMs]), tabs),
          focus: async (_target, call) => void budgets.push(['focus', call.timeoutMs]),
          close: async (_target, call) => void budgets.push(['close', call.timeoutMs]),
        },
      }));
    budgets.length = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 100));
    try {
      expect((await session.observe(OP)).tabs).toEqual({ count: 2, active: 0 });
      await session.app.switchTab(1, OP);
      await session.app.closeTab(1, OP);
    } finally {
      clock.mockRestore();
    }
    // A listing that opens a step has the whole budget; what follows it has only what the step left.
    expect(budgets.map(([method, timeoutMs]) => [method, timeoutMs < OP.timeoutMs])).toEqual([
      ['list', true],
      ['list', false],
      ['focus', true],
      ['list', false],
      ['close', true],
    ]);
  });

  it('drops the tabs from an observation that spent its whole budget, rather than list them past it', async () => {
    let listed = 0;
    let now = Date.now();
    const session = await sessionOver(observingHandle({
        observe: async () => {
          now += OP.timeoutMs;
          return snapshot([node('n1', 'Save')]);
        },
        screens: { list: async () => (listed += 1, []), focus: async () => undefined, close: async () => undefined },
      }));
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const observation = await session.observe(OP);
      expect(observation.tabs).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
    expect(listed).toBe(0);
  });

  it('takes the tabs an observation reports from its snapshot without listing the screens', async () => {
    let listed = 0;
    let tabs: NonNullable<EngineSnapshot['tabs']> = { count: 3, active: 2 };
    const session = await sessionOver(observingHandle({
      observe: async () => snapshot([node('n1', 'Save')], { tabs }),
      screens: { list: async () => (listed += 1, []), focus: async () => undefined, close: async () => undefined },
    }));
    expect((await session.observe(OP)).tabs).toEqual({ count: 3, active: 2 });
    tabs = { count: 1, active: 0 };
    expect((await session.observe(OP)).tabs).toBeUndefined();
    tabs = { count: 2, active: 2 };
    expect((await session.observe(OP)).tabs).toBeUndefined();
    expect(listed).toBe(0);
  });

  it('places the observed screen, not the focused one, among the listed tabs of a snapshot that reports none', async () => {
    const listed = [
      { id: 's1', title: 'One', focused: true, first: false },
      { id: 's2', title: 'Two', focused: false, first: true },
      { id: 's3', title: 'Three', focused: false, first: false },
    ];
    const session = await sessionOver(observingHandle({
      screens: { list: async () => listed, focus: async () => undefined, close: async () => undefined },
    }));
    expect((await session.observe(OP)).tabs).toEqual({ count: 3, active: 0 });
    expect((await session.observe({ ...OP, screenId: 's3' })).tabs).toEqual({ count: 3, active: 2 });
    expect((await session.observe({ ...OP, screenId: FIRST_SCREEN })).tabs).toEqual({ count: 3, active: 1 });
  });

  it('throws a failure the screen listing surfaced after an observation, and drops the tabs when the listing ran out of time', async () => {
    let failure: Error = new TestError('ACTION_FAILED', 'route handler failed: boom');
    const session = await sessionOver(observingHandle({
      screens: {
        list: async () => {
          throw failure;
        },
        focus: async () => undefined,
        close: async () => undefined,
      },
    }));
    await expect(session.observe(OP)).rejects.toThrow(/route handler failed: boom/);
    // How a browser engine latches a dialog nothing answered, for the next call to throw.
    failure = new EngineError('INVALID_STATE', 'unhandled alert dialog: hi', { retryable: false });
    await expect(session.observe(OP)).rejects.toThrow(/unhandled alert dialog: hi/);
    failure = new EngineError('OPERATION_TIMEOUT', 'the listing ran out of time', { retryable: false });
    expect((await session.observe(OP)).tabs).toBeUndefined();
    failure = new EngineError('NODE_STALE', 'a window closed under the read', { retryable: true });
    expect((await session.observe(OP)).tabs).toBeUndefined();
  });

  it('carries the engine location and viewport onto the observation', async () => {
    const session = await sessionOver(observingHandle({ observe: async () => snapshot([], { location: 'app://device/Home' }) }));
    const observation = await session.observe(OP);
    expect(observation.location).toBe('app://device/Home');
    expect(observation.viewport).toEqual({ width: 1280, height: 720 });
  });

  it('derives the grammar verbs from the declared action kinds and hooks', async () => {
    const verbs = async (extra: ToyHandle) =>
      [...(await sessionOver(observingHandle(extra))).verbs].toSorted();
    const perform = async () => undefined;
    const performAt = async () => undefined;
    const kinds = (...actions: Parameters<typeof LOCATOR_ACTION_KINDS.includes>[0][]) => ({ actions: { kinds: actions }, perform });
    expect(await verbs({})).toEqual([]);
    expect(await verbs({ actions: { kinds: LOCATOR_ACTION_KINDS }, perform })).toEqual([
      'check',
      'doubleTap',
      'drag',
      'hover',
      'longPress',
      'press',
      'scroll',
      'scrollTo',
      'scrollUntil',
      'secondaryTap',
      'select',
      'tap',
      'type',
      'typeSecret',
      'upload',
    ]);
    expect(await verbs(kinds('tap'))).toEqual(['tap']);
    expect(await verbs(kinds('doubleTap', 'longPress', 'secondaryTap'))).toEqual(['doubleTap', 'longPress', 'secondaryTap']);
    expect(await verbs(kinds('fill'))).toEqual(['type', 'typeSecret']);
    expect(await verbs(kinds('press'))).toEqual(['press']);
    expect(await verbs(kinds('selectOption'))).toEqual(['select']);
    expect(await verbs(kinds('swipe'))).toEqual(['scroll', 'scrollUntil']);
    expect(await verbs(kinds('hover', 'dragTo', 'scrollIntoView', 'setInputFiles'))).toEqual(['drag', 'hover', 'scrollTo', 'upload']);
    // `check` sets a state, so it needs both directions; `clear` and `focus` unlock nothing for the agent.
    expect(await verbs(kinds('check', 'uncheck'))).toEqual(['check']);
    expect(await verbs(kinds('check', 'clear', 'focus'))).toEqual([]);
    // The point verbs need their own pointer kind; other pointer kinds alone offer nothing.
    expect(await verbs({ performAt, pointerActions: { kinds: ['tap', 'hover'] } })).toEqual(['hoverAt', 'tapAt']);
    expect(await verbs({ performAt, pointerActions: { kinds: ['hover'] } })).toEqual(['hoverAt']);
    expect(await verbs({ performAt, pointerActions: { kinds: ['dragTo'] } })).toEqual(['dragAt']);
    expect(await verbs({ performAt, pointerActions: { kinds: ['swipeTo'] } })).toEqual(['swipeAt']);
    expect(await verbs({ performAt, pointerActions: { kinds: ['longPress', 'doubleTap'] } })).toEqual([]);
    const keyboard = { type: async () => undefined, press: async () => undefined };
    expect(await verbs({ keyboard })).toEqual(['pressKey', 'typeText']);
    expect(await verbs({ keyboard: { ...keyboard, dismiss: async () => undefined } })).toEqual(['dismissKeyboard', 'pressKey', 'typeText']);
    expect(await verbs({ navigate: async () => undefined })).toEqual(['navigate']);
    expect(await verbs({ back: async () => undefined, restart: async () => undefined })).toEqual(['back']);
    expect(await verbs({ restart: async () => undefined, reset: async () => undefined })).toEqual([]);
    expect(await verbs({ resize: async () => undefined })).toEqual(['resize']);
    expect(await verbs({ screens: { list: async () => [], focus: async () => undefined, close: async () => undefined } })).toEqual(['closeTab', 'switchTab']);
  });

  it('rejects a superseded located ref but lets observation refs through to the engine', async () => {
    const performed: string[] = [];
    const session = await sessionOver(observingHandle({
          locate: async () => [node('n1', 'Save')],
          actions: { kinds: ['tap'] },
          perform: async (ref) => void performed.push(ref.revision),
        }));
    const [first] = await session.locate(ROWS, OP);
    await session.locate(ROWS, OP);
    await expect(session.perform(first!, { kind: 'tap' }, OP)).rejects.toMatchObject({ code: 'NODE_STALE' });
    // The same id from an observation is the engine's to check, not the adapter's.
    const observed = await session.observe(OP);
    await session.perform({ id: 'n1', revision: observed.revision }, { kind: 'tap' }, OP);
    expect(performed).toEqual([observed.revision]);
  });

  it('reads back every ref of a locate with more matches than the located-ref bound', async () => {
    const many = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => node(`${prefix}${i}`, `Row ${i}`));
    let nodes = many('a', 2100);
    const session = await sessionOver(observingHandle({ locate: async () => nodes }));
    const refs = await session.locate(ROWS, OP);
    expect(refs).toHaveLength(2100);
    const read = await Promise.all(refs.map((ref) => session.read(ref, OP)));
    expect(read.map((n) => n.name)).toEqual(nodes.map((n) => n.name));
    // A later, smaller locate still prunes the older refs back to the bound.
    nodes = many('b', 10);
    const later = await session.locate(ROWS, OP);
    await expect(Promise.all(later.map((ref) => session.read(ref, OP)))).resolves.toHaveLength(10);
    await expect(session.read(refs[0]!, OP)).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(session.read(refs.at(-1)!, OP)).resolves.toMatchObject({ name: 'Row 2099' });
  });

  it('disposes the handle exactly once on close, under the close call\'s signal', async () => {
    const disposals: EngineDisposeOptions[] = [];
    const handle: EngineSessionHandle = { ...observingHandle(), dispose: async (options) => void disposals.push(options) };
    const session = await openEngineSession(defineEngine(bareEngine({ start: async () => ({ open: async () => handle, dispose: async () => undefined }) })));
    await session.close({ ...OP, timeoutMs: 7_000 });
    await session.close({ ...OP, timeoutMs: 7_000 });
    expect(disposals).toHaveLength(1);
    expect(disposals[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(disposals[0]!.signal.aborted).toBe(false);
  });

  it('reports missing observation as an unsupported capability', async () => {
    const session = await sessionOver({}, { name: 'bare', platform: 'bare' });
    await expect(session.observe(OP)).rejects.toThrow(/no engine capability for observation/);
    expect(session.verbs.size).toBe(0);
  });
});

describe("a handle's facts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('give up on a handle whose info() ignores its budget, and the open still succeeds', async () => {
    const budget = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => (ms === 5000 ? budget.signal : new AbortController().signal));
    const opening = sessionOver({ info: () => new Promise<never>(() => undefined) });
    await vi.waitFor(() => expect(timeout).toHaveBeenCalledWith(5000));
    budget.abort();
    const session = await opening;
    expect(session.environment.read((text) => text)).toBeUndefined();
    await session.close(OP);
  });

  it('are read again as the attempt settles, so what exists only once the page opened reaches the trace', async () => {
    let page = false;
    const session = await sessionOver({ info: async () => ({ browser: 'chromium 159', ...(page ? { 'user agent': 'Mozilla/5.0' } : {}) }) });
    expect(session.environment.read((text) => text)).toEqual({ browser: 'chromium 159' });
    page = true;
    await session.settle(OP);
    expect(session.environment.read((text) => text)).toEqual({ browser: 'chromium 159', 'user agent': 'Mozilla/5.0' });
    await session.close(OP);
  });
});

describe('createHandleSession pixels-only observation', () => {
  it('requires explicit fallback permission and discards stale semantic content', async () => {
    let raw: EngineSnapshot = {
      root: { ref: { id: 'root', revision: '' } },
      viewport: { width: 2, height: 2 },
      treeUnavailable: true,
      pixels: { data: new Uint8Array(8), mediaType: 'image/png', width: 2, height: 2, scale: 1 },
    };
    const received: unknown[] = [];
    const session = await sessionOver(observingHandle({ observe: async (options) => { received.push(options); return raw; } }));
    await expect(session.observe(OP)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    const captured = await session.observe(OP, { pixelFallback: true });
    expect(received.at(-1)).toEqual({ pixelFallback: true });
    expect(captured.kind).toBe('pixels');
    expect(captured).not.toHaveProperty('tree');
    expect(captured.root.revision).toBe(captured.revision);
    raw = { ...raw, root: { ...raw.root, children: [node('stale', 'Old control')] } };
    await expect(session.observe(OP, { pixelFallback: true })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    raw = { root: raw.root, viewport: raw.viewport, treeUnavailable: true };
    await expect(session.observe(OP, { pixelFallback: true })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('accepts a snapshot with no nodes and pixels: a vision-only body is observable', async () => {
    const pixels = { data: new Uint8Array(8), mediaType: 'image/png' as const, width: 4, height: 2, scale: 1 };
    const session = await sessionOver({ observe: async () => snapshot([], { pixels, maskedRegionCount: 0 }) }, { name: 'vision', platform: 'fake' });
    const observation = await session.observe(OP, { pixels: true });
    assert(observation.kind === 'semantic');
    expect(observation.tree.role).toBe('root');
    expect(observation.tree.children ?? []).toHaveLength(0);
    expect(observation.pixels).toBe(pixels);
    expect(observation.redaction).toEqual({ secureNodeCount: 0, maskedRegionCount: 0 });
  });

  it('keeps pixels only when the masked regions cover every secure node, and marks a screenshot it cannot keep as withheld', async () => {
    const pixels = { data: new Uint8Array(8), mediaType: 'image/png' as const, width: 4, height: 2, scale: 1 };
    const pin: SemanticNode = { ref: { id: 'pin', revision: '' }, role: 'textbox', name: 'PIN', states: { secure: true } };
    const label: SemanticNode = { ref: { id: 'label', revision: '' }, role: 'text', text: 'Sign in' };
    let raw = snapshot([pin, label]);
    const session = await sessionOver(observingHandle({ observe: async () => raw }));
    const look = async (next: EngineSnapshot) => {
      raw = next;
      const observation = await session.observe(OP, { pixels: true });
      assert(observation.kind === 'semantic');
      return { pixels: observation.pixels, withheld: observation.pixelsWithheld };
    };
    expect(await look(snapshot([pin, label], { pixels, maskedRegionCount: 1 }))).toEqual({ pixels, withheld: undefined });
    // Sent without proof, or withheld by the engine: either way the session keeps no image.
    expect(await look(snapshot([pin, label], { pixels }))).toEqual({ pixels: undefined, withheld: 'MASKING_UNPROVEN' });
    expect(await look(snapshot([pin, label], { maskedRegionCount: 0 }))).toEqual({ pixels: undefined, withheld: 'MASKING_UNPROVEN' });
    // No screenshot taken withholds nothing.
    expect(await look(snapshot([pin, label]))).toEqual({ pixels: undefined, withheld: undefined });
    // One the engine withheld is withheld even where the tree shows nothing to mask: a tree read in part can leave a secure field out.
    expect(await look(snapshot([label], { maskedRegionCount: 0, truncated: true }))).toEqual({ pixels: undefined, withheld: 'MASKING_UNPROVEN' });
    // A count no pixels request asked for withholds nothing either.
    raw = snapshot([pin, label], { maskedRegionCount: 0 });
    const unasked = await session.observe(OP);
    assert(unasked.kind === 'semantic');
    expect(unasked.pixelsWithheld).toBeUndefined();
  });
});

describe('engine targets in config', () => {
  const ROOT = '/tmp/e2e-engine-config';

  it('rejects an engine without a platform, or with an empty one, naming the engine', () => {
    expect(() => defineEngine(bareEngine({ name: 'x', platform: ' ' }))).toThrow(
      'engine "x": platform must be a non-empty string',
    );
    expect(() => defineEngine({ name: 'x', version: '1' } as never)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('engine "x": platform must be a non-empty string') }),
    );
  });

  it('resolves an engine target on any platform without an app url', () => {
    const engine = defineEngine(bareEngine({ platform: 'ios' }));
    const config = resolveConfig(
      { targets: [{ name: 'ios-simulator', engine }] },
      { projectRoot: ROOT, env: {} as NodeJS.ProcessEnv },
    );
    const target = config.targets[0];
    expect(target?.engine?.name).toBe('toy');
    expect(target?.platform).toBe('ios');
    expect(target?.app).toMatchObject({ base: undefined, site: undefined, identity: undefined });
  });

  it('rejects a non-handle engine value', () => {
    expect(() =>
      resolveConfig(
        { targets: [{ name: 'ios', engine: { name: 'raw' } as never }] },
        { projectRoot: ROOT, env: {} as NodeJS.ProcessEnv },
      ),
    ).toThrow(/defineEngine/);
  });

  it('accepts a video mode on a target whose engine records none; the runner grades it later', () => {
    const config = resolveConfig(
      { targets: [{ name: 'ios', engine: stubEngine('ios'), video: 'on' }] },
      { projectRoot: ROOT, env: {} as NodeJS.ProcessEnv },
    );
    expect(config.targets[0]!.video).toEqual({ mode: 'on', source: 'target' });
  });

  it('accepts agent options alongside an executor', () => {
    const executor = { name: 'custom-brain', runStep: async () => ({ status: 'passed' as const, summary: 'ok' }) };
    const config = resolveConfig(
      {
        targets: [{ name: 'ios', engine: stubEngine('ios') }],
        agents: { default: { executor, maxModelCalls: 40, context: 'device hints' } },
      },
      { projectRoot: ROOT, env: {} as NodeJS.ProcessEnv },
    );
    expect(config.agent.executor?.name).toBe('custom-brain');
    expect(config.agent.maxModelCalls).toBe(40);
    expect(config.agent.context).toBe('device hints');
  });
});
