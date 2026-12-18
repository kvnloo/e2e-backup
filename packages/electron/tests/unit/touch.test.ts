import { describe, expect, it } from 'vitest';
import type { EngineCall, PointerAction } from '@e2e-dev/core/engine';
import { performAtPoint, performOnNode, type ActionContext } from '../../src/actions.ts';
import { withBudget } from '../../src/budget.ts';
import { Connection, type Session } from '../../src/cdp/connection.ts';
import { HeldInput, Keyboard, Mouse, Touchscreen } from '../../src/cdp/input.ts';
import { followOtherRenderers, touchEmulationError, type DevTools } from '../../src/devtools.ts';
import { PageTarget } from '../../src/page.ts';
import type { AppWindow, Windows } from '../../src/windows.ts';
import { testSurface } from './helpers/surface.ts';

type Sent = {
  readonly method: string;
  readonly type?: string;
  readonly key?: string;
  readonly modifiers?: number;
  readonly touchPoints?: readonly { readonly x: number; readonly y: number }[];
};

type WindowOptions = {
  /** Fails the send of a touch or key event this picks, as a renderer that rejects it. */
  readonly failWhen?: (event: Sent) => boolean;
  /** Closes the window as the send of this touch event type reaches it, as a button that closes its window on touchstart. */
  readonly closeAt?: string;
  /** Drops the connection once the send of this touch event type was answered: the window closes with no target destroyed. */
  readonly dropAfter?: string;
  /** Answers the send of this touch event type only after 500ms, as a renderer busy with a long task. */
  readonly slowAt?: string;
  /** Never answers the first send of this touch event type, as a renderer stuck in a long task. */
  readonly hangAt?: string;
};

/** A window that records the input it is sent. */
function windowOf(options: WindowOptions = {}): { readonly window: AppWindow; readonly sent: Sent[]; close(): void } {
  const sent: Sent[] = [];
  let closed = false;
  let destroyed = false;
  let hung = false;
  const session = {
    send: async (method: string, params: Record<string, unknown> = {}) => {
      if (closed) throw new Error('Target closed');
      // The check that the window is open before an input starts.
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      sent.push({ method, ...params });
      const type = params['type'] ?? 'none';
      if (options.failWhen?.({ method, ...params }) === true) throw new Error('Input.dispatchKeyEvent: Internal error');
      if (type === options.closeAt) {
        closed = true;
        destroyed = true;
        throw new Error('Target closed');
      }
      if (type === options.dropAfter) closed = true;
      if (type === options.slowAt) await new Promise((resolve) => setTimeout(resolve, 500));
      if (type === options.hangAt && !hung) {
        hung = true;
        await new Promise(() => undefined);
      }
      // A 20x20 node at the window's top left, in a 400x300 window.
      if (method === 'DOM.getContentQuads') return { quads: [[0, 0, 20, 0, 20, 20, 0, 20]] };
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 400, clientHeight: 300 } };
      return {};
    },
    isDetached: () => closed,
  } as unknown as Session;
  const target = { session };
  const held = new HeldInput();
  const keyboard = new Keyboard(target, held);
  const page = {
    session,
    keyboard,
    mouse: new Mouse(target, keyboard, held),
    touchscreen: new Touchscreen(target, keyboard),
    isClosed: () => closed,
    documentNavigations: 0,
    closedAlone: () => Promise.resolve(destroyed),
    evaluate: () => (closed ? Promise.reject(new Error('Target closed')) : Promise.resolve(undefined)),
  };
  return {
    window: { page } as unknown as AppWindow,
    sent,
    close: () => {
      closed = true;
    },
  };
}

function call(timeoutMs = 5_000, signal = new AbortController().signal): EngineCall {
  return { signal, timeoutMs, origin: 'test' };
}

function context(touchscreen: boolean, devtools?: DevTools): ActionContext {
  return { touchscreen, devtools } as ActionContext;
}

/** The page side of a node that is enabled and uncovered. */
const READY_NODE = {
  callOn: (_page: unknown, _backendNodeId: number, name: string) => Promise.resolve(name === 'checkEnabled' || name === 'hitTest' ? { ok: true } : undefined),
} as unknown as DevTools;

/** Runs one pointer action at a point the way the engine does: within one operation's budget. */
function at(window: AppWindow, action: PointerAction, touchscreen = true, operation = call()): Promise<void> {
  return withBudget(operation, action.kind, (budget) => performAtPoint(context(touchscreen), window, { x: 100, y: 150 }, action, budget));
}

type Command = { readonly id: number; readonly method: string; readonly params: Record<string, unknown>; readonly sessionId?: string };

/**
 * A page's session whose browser the test plays: the commands sent, and a way
 * to send an event or an answer back. A frame of another site attaches as `F1`.
 */
function frameHost(touchscreen: boolean): { readonly sent: Command[]; readonly failures: unknown[]; readonly scopes: ('window' | 'frame')[]; readonly frameSent: () => string[]; receive(message: object): void } {
  const sent: Command[] = [];
  const failures: unknown[] = [];
  const scopes: ('window' | 'frame')[] = [];
  let onMessage: (message: string) => void = () => undefined;
  const connection = new Connection({
    send: (message) => void sent.push(JSON.parse(message) as Command),
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });
  const page = { navigatedInChildFrame: () => undefined } as unknown as PageTarget;
  followOtherRenderers(page, connection.session('P1'), connection, touchscreen, (cause, scope) => {
    failures.push(cause);
    scopes.push(scope);
  });
  return {
    sent,
    failures,
    scopes,
    frameSent: () => sent.filter((command) => command.sessionId === 'F1').map((command) => command.method),
    receive: (message) => onMessage(JSON.stringify(message)),
  };
}

const ATTACHED_FRAME = {
  method: 'Target.attachedToTarget',
  sessionId: 'P1',
  params: { sessionId: 'F1', targetInfo: { targetId: 'T1', type: 'iframe', title: '', url: 'https://other.test/', attached: true, canAccessOpener: false }, waitingForDebugger: true },
};

const kinds = (sent: readonly Sent[]): string[] => sent.map((event) => `${event.method.replace('Input.dispatch', '')} ${event.type ?? ''}`.trim());

/** The key and touch events sent, each with the modifier mask it carried. */
const keysAndTouches = (sent: readonly Sent[]): string[] =>
  sent.filter((event) => event.method === 'Input.dispatchKeyEvent' || event.method === 'Input.dispatchTouchEvent').map((event) => `${event.type ?? ''} ${event.key ?? ''} ${event.modifiers ?? ''}`.replace(/ +/g, ' ').trim());

describe('a touchscreen', () => {
  it('taps with a finger, and never moves the mouse', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
    expect(sent[0]?.touchPoints).toEqual([{ x: 100, y: 150 }]);
  });

  it('cancels a slow touchStart before the step ends and never cancels a later gesture', async () => {
    let releaseFirst: () => void = () => undefined;
    let starts = 0;
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        if (params['type'] === 'touchStart') {
          starts += 1;
          if (starts === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
        }
        return method === 'Runtime.evaluate' ? { result: { value: true } } : {};
      },
      isDetached: () => false,
    } as unknown as Session;
    const page = new PageTarget('T1', session, 'about:blank');
    const window = { page, serial: 1 } as unknown as AppWindow;
    const inputKinds = (): string[] => kinds(sent.filter((event) => event.method.startsWith('Input.')));
    await expect(at(window, { kind: 'tap' }, true, call(200))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    // The cancel went out before the step returned, so the finger is already up before the next gesture starts.
    expect(inputKinds()).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
    await at(window, { kind: 'tap' });
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inputKinds()).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel', 'TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('never cancels a later touch when the lift of an earlier one fails late', async () => {
    let failFirstEnd: () => void = () => undefined;
    let answerSecondStart: () => void = () => undefined;
    let starts = 0;
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        if (params['type'] === 'touchStart') {
          starts += 1;
          if (starts === 2) await new Promise<void>((resolve) => { answerSecondStart = resolve; });
        }
        if (params['type'] === 'touchEnd' && starts === 1) {
          await new Promise<void>((_, reject) => { failFirstEnd = () => reject(new Error('Input.dispatchTouchEvent: Internal error')); });
        }
        return method === 'Runtime.evaluate' ? { result: { value: true } } : {};
      },
      isDetached: () => false,
    } as unknown as Session;
    const window = { page: new PageTarget('T1', session, 'about:blank'), serial: 1 } as unknown as AppWindow;
    await expect(at(window, { kind: 'tap' }, true, call(200))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    // The second finger is down when the first lift fails.
    const second = at(window, { kind: 'tap' });
    await expect.poll(() => starts).toBe(2);
    failFirstEnd();
    await new Promise((resolve) => setTimeout(resolve, 20));
    answerSecondStart();
    await second;
    expect(kinds(sent.filter((event) => event.method.startsWith('Input.')))).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd', 'TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('releases the modifier a timed-out tap pressed before the next tap, and keeps the keys the test holds', async () => {
    const { window, sent } = windowOf({ hangAt: 'touchStart' });
    await window.page.keyboard.down('Control');
    const tapWithShift = withBudget(call(200), 'tap', (budget) => performOnNode(context(true, READY_NODE), window, 7, { kind: 'tap', modifiers: ['Shift'] }, budget));
    await expect(tapWithShift).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await at(window, { kind: 'tap' });
    // Control is 2 in the modifier mask, and Shift 8.
    expect(keysAndTouches(sent)).toEqual(['rawKeyDown Control 2', 'rawKeyDown Shift 10', 'touchStart 10', 'touchCancel 10', 'keyUp Shift 2', 'touchStart 2', 'touchEnd 2']);
    expect(window.page.keyboard.holds('Control')).toBe(true);
  });

  it('releases the modifier when point resolution hangs past the step timeout, before the next tap', async () => {
    const { window, sent } = windowOf();
    const hanging = { callOn: () => new Promise(() => undefined) } as unknown as DevTools;
    const tapWithShift = withBudget(call(200), 'tap', (budget) => performOnNode(context(true, hanging), window, 7, { kind: 'tap', modifiers: ['Shift'] }, budget));
    await expect(tapWithShift).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await at(window, { kind: 'tap' });
    expect(keysAndTouches(sent)).toEqual(['rawKeyDown Shift 8', 'keyUp Shift 0', 'touchStart 0', 'touchEnd 0']);
  });

  it('never sends an unmodified touch when point resolution finishes after early modifier release', async () => {
    const { window, sent } = windowOf();
    // Point resolution finishes at 175 ms, after the 150 ms early-release timer on a 200 ms budget but before the 200 ms deadline.
    const slowPoint = {
      callOn: async (_page: unknown, _node: number, name: string) => {
        if (name === 'hitTest') await new Promise((resolve) => setTimeout(resolve, 175));
        return { ok: true };
      },
    } as unknown as DevTools;
    const tapWithShift = withBudget(call(200), 'tap', (budget) => performOnNode(context(true, slowPoint), window, 7, { kind: 'tap', modifiers: ['Shift'] }, budget));
    await expect(tapWithShift).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('cancelled before it ended') }),
    });
    expect(keysAndTouches(sent)).toEqual(['rawKeyDown Shift 8', 'keyUp Shift 0']);
  });

  it('fails closed when touchscreen emulation failed on a live window', async () => {
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        return {};
      },
    } as unknown as Session;
    const page = new PageTarget('T1', session, 'about:blank', undefined, undefined, true);
    page.failTouchEmulation('window', touchEmulationError('window', new Error('Emulation.setTouchEmulationEnabled: Method not found')));
    await expect(at({ page, serial: 1 } as unknown as AppWindow, { kind: 'tap' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('touchscreen emulation failed') });
    expect(sent).toEqual([]);
  });

  it('fails every action on a node of a window that refused touchscreen emulation, a mouse click as a touch tap', async () => {
    const surface = testSurface({}, { touchscreen: true });
    Object.defineProperty(Reflect.get(surface, 'app'), 'running', { value: true });
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        return {};
      },
    } as unknown as Session;
    const page = new PageTarget('T1', session, 'about:blank', undefined, undefined, true);
    const window = (Reflect.get(surface, 'windowList') as Windows).add(page);
    page.failTouchEmulation('window', touchEmulationError('window', new Error('Emulation.setTouchEmulationEnabled: Internal error')));
    const ref = { id: `${window?.serial ?? 0}.${page.generation}.n1`, revision: '' };
    await expect(surface.perform(ref, { kind: 'tap', pointer: 'mouse' }, call())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(surface.perform(ref, { kind: 'tap' }, call())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(surface.measureViewportIntersection(ref, call())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(sent).toEqual([]);
  });

  it('double-taps as two finger taps', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'doubleTap' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd', 'TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('clicks with the mouse when the test asked for a click', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap', pointer: 'mouse' });
    expect(kinds(sent)).toEqual(['MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased']);
  });

  it('keeps hover and secondary taps on the mouse', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'hover' });
    await at(window, { kind: 'secondaryTap' });
    expect(kinds(sent)).toEqual(['MouseEvent mouseMoved', 'MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased']);
  });

  it('sends mouse input for every tap when the target emulates no touchscreen', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap' }, false);
    await at(window, { kind: 'doubleTap' }, false);
    expect(kinds(sent)).toEqual(['MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased', 'MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased', 'MouseEvent mousePressed', 'MouseEvent mouseReleased']);
  });

  it('reports a tap whose connection to the app dropped as the finger went down as one that may have landed', async () => {
    let dropped = (): void => undefined;
    const connection = new Connection({
      send: (message) => {
        if (message.includes('"touchStart"')) queueMicrotask(dropped);
      },
      onMessage: () => undefined,
      onClose: (handler) => {
        dropped = handler;
      },
      close: () => undefined,
    });
    const page = new PageTarget('T1', connection.session('S1'), 'about:blank');
    await expect(at({ page, serial: 1 }, { kind: 'tap' })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('reports a double tap whose connection to the app dropped between its taps as one that may have landed', async () => {
    const { window, sent } = windowOf({ dropAfter: 'touchEnd' });
    await expect(at(window, { kind: 'doubleTap' })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it.each([
    ['tap', { kind: 'tap' }, 'touchStart'],
    ['doubleTap', { kind: 'doubleTap' }, 'touchEnd'],
  ] satisfies [string, PointerAction, string][])('succeeds at a %s whose window closes once the finger went down', async (_name, action, closeAt) => {
    const { window, sent } = windowOf({ closeAt });
    await expect(at(window, action)).resolves.toBeUndefined();
    expect(kinds(sent)[0]).toBe('TouchEvent touchStart');
  });

  it('releases every modifier a tap pressed, and fails the tap when one does not come up', async () => {
    const { window, sent } = windowOf({ failWhen: (event) => event.type === 'keyUp' && event.key === 'Alt' });
    const tap = withBudget(call(), 'tap', (budget) => performOnNode(context(true, READY_NODE), window, 7, { kind: 'tap', modifiers: ['Control', 'Alt', 'Shift'] }, budget));
    await expect(tap).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(keysAndTouches(sent)).toEqual(['rawKeyDown Control 2', 'rawKeyDown Alt 3', 'rawKeyDown Shift 11', 'touchStart 11', 'touchEnd 11', 'keyUp Shift 3', 'keyUp Alt 2', 'keyUp Control 0']);
  });

  it('fails a tap whose window closed before the finger went down, and sends nothing', async () => {
    const { window, sent, close } = windowOf();
    close();
    await expect(at(window, { kind: 'doubleTap' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(sent).toEqual([]);
  });

});

describe('a touchscreen in a frame of another site', () => {
  it('holds the frame until it reads as a touchscreen, then lets it run', async () => {
    const { sent, frameSent, receive } = frameHost(true);
    expect(sent[0]).toMatchObject({ method: 'Target.setAutoAttach', sessionId: 'P1', params: { waitForDebuggerOnStart: true } });
    receive(ATTACHED_FRAME);
    expect(frameSent()).toEqual(['Target.setAutoAttach', 'Page.enable', 'Emulation.setTouchEmulationEnabled']);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, result: {} });
    await expect.poll(frameSent).toEqual(['Target.setAutoAttach', 'Page.enable', 'Emulation.setTouchEmulationEnabled', 'Runtime.runIfWaitingForDebugger']);
  });

  it('lets a frame that closed run, and reports nothing', async () => {
    const { sent, failures, frameSent, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, error: { code: -32000, message: 'Target closed' } });
    await expect.poll(frameSent).toContain('Runtime.runIfWaitingForDebugger');
    expect(failures).toEqual([]);
  });

  it('lets the frame run when it fails to read as a touchscreen, and reports the failure', async () => {
    const { sent, failures, frameSent, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, error: { code: -32601, message: 'Method not found' } });
    await expect.poll(frameSent).toContain('Runtime.runIfWaitingForDebugger');
    expect(failures).toEqual([expect.objectContaining({ message: 'Emulation.setTouchEmulationEnabled: Method not found' })]);
  });

  it('reports a live frame that fails to run once it reads as a touchscreen', async () => {
    const { sent, failures, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, result: {} });
    await expect.poll(() => sent.find((command) => command.method === 'Runtime.runIfWaitingForDebugger')).toBeDefined();
    const run = sent.find((command) => command.method === 'Runtime.runIfWaitingForDebugger');
    receive({ id: run?.id, error: { code: -32000, message: 'Internal error' } });
    await expect.poll(() => failures).toEqual([expect.objectContaining({ message: 'Runtime.runIfWaitingForDebugger: Internal error' })]);
  });

  it('reports a frame that fails to follow the frames of other sites inside it, and tags a page auto-attach failure as window scope', async () => {
    const { sent, failures, scopes, receive } = frameHost(true);
    const pageFollow = sent.find((command) => command.sessionId === 'P1' && command.method === 'Target.setAutoAttach');
    receive({ id: pageFollow?.id, sessionId: 'P1', error: { code: -32601, message: 'Method not found' } });
    await expect.poll(() => scopes).toEqual(['window']);
    receive(ATTACHED_FRAME);
    const follow = sent.find((command) => command.sessionId === 'F1' && command.method === 'Target.setAutoAttach');
    receive({ id: follow?.id, sessionId: 'F1', error: { code: -32601, message: 'Method not found' } });
    await expect.poll(() => failures).toHaveLength(2);
    expect(scopes).toEqual(['window', 'frame']);
  });

  it('holds no frame when the target emulates no touchscreen', () => {
    const { sent, frameSent, receive } = frameHost(false);
    expect(sent[0]).toMatchObject({ method: 'Target.setAutoAttach', params: { waitForDebuggerOnStart: false } });
    receive({ ...ATTACHED_FRAME, params: { ...ATTACHED_FRAME.params, waitingForDebugger: false } });
    expect(frameSent()).toEqual(['Target.setAutoAttach', 'Page.enable']);
  });
});
