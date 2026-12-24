import type { EngineCall } from '@e2e-dev/core/engine';
import { isUnreadableScreen } from './errors.ts';
import { deletesFromNode, describeField, sendSoftKey, softKey, typesIntoNode } from './keyboard.ts';
import { focusAfterTap, type Aim, type NodeBinding } from './screen.ts';
import { notActionable, sleep, unsupported, type InputBudget } from './support.ts';
import type { SurfaceHost } from './surface-rest.ts';
import type { SurfaceScroll } from './surface-scroll.ts';

export type Reached = Pick<Aim, 'point' | 'target'>;

interface KeyTarget {
  readonly host: SurfaceHost;
  readonly scroll: SurfaceScroll;
  readonly entry: NodeBinding;
  readonly operation: EngineCall;
  readonly input: InputBudget;
  readonly reach: () => Promise<Reached>;
}

const FOCUS_WAIT_MS = 2_000;

export async function pressKey(target: KeyTarget, key: string): Promise<unknown> {
  const { host: { link, rest }, entry, operation, input, reach } = target;
  const driver = link.requireDriver();
  const sent = softKey(key);
  const field = typesIntoNode(entry);
  const { node } = entry;
  if (sent.kind === 'delete' && (!deletesFromNode(node) || node.states?.disabled === true || node.states?.readonly === true)) {
    const instead = field && node.role === 'other' ? '; an unclassified element may hold text without being a field, so use fill() or clear() on it' : '';
    throw unsupported(`Backspace needs an enabled, editable field; node ${entry.id} is ${describeField(node)}${instead}`);
  }
  if (field && !(await keepsFocus(target))) {
    if (node.states?.disabled === true) {
      throw notActionable(`node ${entry.id} is ${describeField(node)}, which a tap does not focus, so the key would not reach it; nothing was sent. Wait until it is enabled (expect(locator).toBeEnabled()) before pressing`);
    }
    const aim = await reach();
    await input.send((call) => driver.tap(aim, call));
    if (operation.origin === 'agent') await rest.settleScreen(input, operation.signal);
    await tookFocus(target, sent.kind === 'delete');
  }
  return input.send((call) => sendSoftKey(driver, sent, call));
}

async function keepsFocus({ scroll, entry, operation, input }: KeyTarget): Promise<boolean> {
  if (entry.node.states?.focused !== true) return false;
  return focusAfterTap(entry, (await scroll.fullScreen(operation, input)).index) === 'here';
}

async function tookFocus({ host, entry, operation, input }: KeyTarget, requirePositive: boolean): Promise<void> {
  const { pollMs } = host.rest;
  const until = Date.now() + Math.min(FOCUS_WAIT_MS, input.remainingMs() / 2);
  for (;;) {
    let unreadable: unknown;
    let state: 'here' | 'elsewhere' | 'unreported' = 'unreported';
    try {
      state = focusAfterTap(entry, (await host.readScreen(operation, input)).index);
      if (state === 'here' || (!requirePositive && state === 'unreported')) return;
    } catch (cause) {
      if (!isUnreadableScreen(cause)) throw cause;
      unreadable = cause;
    }
    if (Date.now() + pollMs >= until) {
      if (unreadable instanceof Error) throw unreadable;
      const why = state === 'elsewhere' ? ', and another field has it' : '';
      throw notActionable(`node ${entry.id} did not take the focus after a tap${why}, so the key was not sent`);
    }
    await sleep(pollMs, operation.signal);
  }
}
