import { EngineError, SCROLL_STEP, type EngineCall, type LocatorAction, type ScrollEdge, type ViewportSize } from '@e2e-dev/core/engine';
import { cancelled } from './errors.ts';
import { scrollBoxAt, scrollBoxOf } from './nodes.ts';
import type { MobileOptions } from './options.ts';
import { aboveKeyboard, bindNode, refind, type NodeBinding, type Screen, type ScreenRead } from './screen.ts';
import { clipTo, dragToEdge, EDGE_DIRECTION, regionSignature, showsEdge } from './scroll-to.ts';
import { centringDrags, dragWithin, measuresInDp, notActionable, sameRect, sleep, swipeDrags, type Drag, type InputBudget } from './support.ts';
import type { SurfaceHost } from './surface-rest.ts';
import type { Rect } from './wire.ts';

export type SwipeAction = Extract<LocatorAction, { kind: 'swipe' }>;

interface EdgeDrag {
  readonly durationMs: number;
  readonly gapMs: number;
}

const SLOW_EDGE_DRAG: EdgeDrag = { durationMs: 300, gapMs: 0 };

const EDGE_DRAG: Readonly<Record<MobileOptions['platform'], EdgeDrag>> = {
  ios: { durationMs: 60, gapMs: 150 },
  android: { durationMs: 32, gapMs: 0 },
};

function goneFromScreen(entry: NodeBinding): EngineError {
  return new EngineError('NODE_STALE', `node ${entry.id} is gone from the screen; re-resolve`, { retryable: true });
}

function scrollRegion(bounds: Rect | undefined, viewport: ViewportSize, read: ScreenRead, target: string): Rect {
  const rect = bounds === undefined ? undefined : clipTo(bounds, viewport);
  if (rect === undefined || rect.width < 1 || rect.height < 1) throw notActionable(`${target} has no bounds on screen to scroll within`);
  const region = aboveKeyboard(rect, read);
  if (region === undefined) throw notActionable('the soft keyboard is up and its bounds are unknown, so a drag could land on it; dismiss it first');
  if (region.height < 1) throw notActionable(`the soft keyboard covers ${target}; dismiss it first`);
  return region;
}

function edgeBounds(entry: NodeBinding, { index, read }: Screen, recheck: boolean): Rect | undefined {
  const found = refind(entry, index);
  if (found === undefined) throw goneFromScreen(entry);
  const unchanged = read.complete && read.layout === entry.read.layout && read.keyboardVisible === entry.read.keyboardVisible && sameRect(found.node.rect, entry.node.rect);
  if (recheck && !unchanged) {
    throw new EngineError('NODE_STALE', 'the screen changed after the transition check; re-resolve', { retryable: true });
  }
  return found.node.rect;
}

export class SurfaceScroll {
  constructor(private readonly host: SurfaceHost) {}

  async fullScreen(operation: EngineCall, input: InputBudget): Promise<Screen> {
    const latest = this.host.settings.interactiveSnapshots ? undefined : this.host.rest.reusable;
    return latest ?? this.host.readScreen(operation, input);
  }

  screenDrags(screen: Screen, action: SwipeAction): Drag[] {
    const bounds = { x: 0, y: 0, ...screen.viewport };
    const container = scrollBoxAt(screen.index, { x: bounds.width / 2, y: bounds.height / 2 }, action.direction);
    const region = scrollRegion(container ?? bounds, screen.viewport, screen.read, 'the screen');
    return swipeDrags(region, action.direction, action.distance);
  }

  async swipeNode(target: NodeBinding, action: SwipeAction, input: InputBudget, signal: AbortSignal): Promise<void> {
    const { rect } = target.node;
    if (rect === undefined) throw notActionable(`node ${target.id} has no bounds to swipe within`);
    const region = scrollRegion(rect, target.viewport, target.read, `node ${target.id}`);
    await this.pan(swipeDrags(region, action.direction, action.distance), action.durationMs, input, signal);
  }

  async pan(drags: readonly Drag[], durationMs: number, input: InputBudget, signal: AbortSignal): Promise<void> {
    const driver = this.host.link.requireDriver();
    const needed = drags.length * durationMs;
    const remaining = input.remainingMs();
    if (needed >= remaining) {
      const short = new EngineError('OPERATION_TIMEOUT', `the swipe's drags take ${needed} ms, but only ${Math.max(0, Math.floor(remaining))} ms of its timeout remain`, { retryable: false });
      throw new EngineError('OPERATION_TIMEOUT', `${short.message}. Nothing was sent.`, { retryable: false, cause: short });
    }
    for (const { x, y, dx, dy } of drags) {
      if (signal.aborted) throw cancelled('swipe cancelled');
      await input.swipe((call) => driver.swipe({ from: { x, y }, to: { x: x + dx, y: y + dy }, durationMs }, call), durationMs);
    }
  }

  async centre(target: NodeBinding, operation: EngineCall, input: InputBudget): Promise<void> {
    const { options, rest } = this.host;
    const screen = await this.fullScreen(operation, input);
    const found = refind(target, screen.index);
    if (found === undefined) throw goneFromScreen(target);
    const container = scrollBoxOf(found.parent);
    const { rect } = found.node;
    if (container === undefined || rect === undefined) return;
    const region = aboveKeyboard(clipTo(container, screen.viewport), screen.read);
    if (region === undefined || region.width < 1 || region.height < 1) return;
    const visible = {
      ...region,
      hiddenAbove: container.hiddenAbove || region.y > container.y + 1,
      hiddenBelow: container.hiddenBelow || region.y + region.height < container.y + container.height - 1,
    };
    const androidUnit = measuresInDp(options) ? 'dp' : 'px';
    const covered = container.hittable && bindNode(found, screen).aim?.blocked === 'covered';
    const drags = centringDrags(rect, visible, options.platform === 'ios' ? 'points' : androidUnit, covered);
    if (drags.length === 0) return;
    await this.pan(drags, SCROLL_STEP.durationMs, input, operation.signal);
    rest.noteGesture(operation);
  }

  async toEdge(entry: NodeBinding | undefined, edge: ScrollEdge, operation: EngineCall, input: InputBudget, recheck = false): Promise<void> {
    const { options: { platform }, link, rest } = this.host;
    const { signal } = operation;
    const driver = link.requireDriver();
    const first = await this.host.readScreen(operation, input);
    const bounds = entry === undefined ? { x: 0, y: 0, ...first.viewport } : edgeBounds(entry, first, recheck);
    const region = scrollRegion(bounds, first.viewport, first.read, entry === undefined ? 'the screen' : `node ${entry.id}`);
    const signature = ({ index, read }: Screen): string | undefined => (read.complete ? regionSignature(index, region) : undefined);
    const { x, y, dx, dy } = dragWithin(region, EDGE_DIRECTION[edge], 0.5);
    const { seesFrames } = link;
    const { durationMs, gapMs } = seesFrames ? EDGE_DRAG[platform] : SLOW_EDGE_DRAG;
    const swipe = { from: { x, y }, to: { x: x + dx, y: y + dy }, durationMs };
    let shown = first;
    const frames = {
      cameToRest: (limitMs: number) => rest.cameToRestAtEdge(limitMs, input),
      showsEdge: () => showsEdge(shown.index, region, edge),
    };
    await dragToEdge({
      holdMs: durationMs + gapMs,
      dragLength: Math.max(Math.abs(dx), Math.abs(dy)),
      springs: platform === 'ios',
      drag: async (count) => {
        for (let sent = 0; sent < count; sent += 1) {
          if (signal.aborted) throw cancelled('scrollTo cancelled');
          await input.swipe((call) => driver.swipe(swipe, call), durationMs);
          if (gapMs > 0) await sleep(gapMs, signal);
        }
      },
      read: async () => {
        shown = await this.host.readScreen(operation, input);
        return signature(shown);
      },
      ...(seesFrames ? { frames } : {}),
      remainingMs: () => input.remainingMs(),
      wait: (ms) => sleep(ms, signal),
    }, signature(first));
  }
}
