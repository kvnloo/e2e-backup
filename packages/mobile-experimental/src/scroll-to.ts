import { EngineError, type ScrollDirection, type ScrollEdge } from '@e2e-dev/core/engine';
import { scrollBoxAt, type ProjectedNode } from './nodes.ts';
import { centreOf } from './support.ts';
import type { Rect } from './wire.ts';

const RESTLESS_ROLES: ReadonlySet<string> = new Set(['progressbar', 'status']);

const MAX_EDGE_DRAGS = 3;

const MOST_BOUNCE = 0.55;
const BOUNCE_CAP_MS = 1_500;
const BOUNCE_POLL_MS = 100;

const REST_CAP_MS = 2_000;

export const EDGE_DIRECTION: Readonly<Record<ScrollEdge, ScrollDirection>> = { top: 'up', bottom: 'down', left: 'left', right: 'right' };

interface EdgeDevice {
  readonly holdMs: number;
  readonly dragLength: number;
  readonly springs: boolean;
  drag(count: number): Promise<void>;
  read(): Promise<string | undefined>;
  remainingMs(): number;
  wait(ms: number): Promise<void>;
  readonly frames?: { cameToRest(limitMs: number): Promise<boolean>; showsEdge(): boolean | undefined };
}

export async function dragToEdge(device: EdgeDevice, before: string | undefined): Promise<void> {
  let last = before;
  let drags = 0;
  let readMs = 0;
  let dragMs = device.holdMs;
  let doubted = false;
  for (let passes = 0; ; passes += 1) {
    const count = doubted ? 1 : Math.min(passes + 1, MAX_EDGE_DRAGS);
    if (passes > 0 && device.remainingMs() < readMs + dragMs * count) {
      const reason = last === undefined
        ? `the screen was read with nodes left out (the tree was cut) after ${drags} drags, so the edge could not be confirmed`
        : `the content was still moving after ${drags} drags when the budget ran out`;
      throw new EngineError('OPERATION_TIMEOUT', reason, { retryable: false });
    }
    const dragStarted = Date.now();
    await device.drag(count);
    drags += count;
    const readStarted = Date.now();
    dragMs = Math.max(device.holdMs, (readStarted - dragStarted) / count);
    let after = await device.read();
    let still = true;
    readMs = Date.now() - readStarted;
    const { frames } = device;
    const atEdge = frames?.showsEdge();
    const moreAhead = !device.springs && atEdge === false;
    if (after === last ? !moreAhead || doubted : atEdge === true || (!moreAhead && bounces(last, after, device.dragLength * MOST_BOUNCE))) {
      const waitMs = Math.min(REST_CAP_MS, device.remainingMs() - readMs);
      if (frames !== undefined && waitMs > 0 && (await frames.cameToRest(waitMs))) after = await device.read();
      else if (frames !== undefined || after !== last) ({ last: after, still } = await readStill(device, after, readMs));
    }
    if (still && after !== undefined && after === last) {
      if (doubted || frames?.showsEdge() !== false) return;
      doubted = true;
    } else {
      doubted = false;
    }
    last = after;
  }
}

async function readStill(device: EdgeDevice, first: string | undefined, readMs: number): Promise<{ readonly last: string | undefined; readonly still: boolean }> {
  const until = Date.now() + BOUNCE_CAP_MS;
  let last = first;
  while (Date.now() < until && device.remainingMs() > BOUNCE_POLL_MS + readMs) {
    await device.wait(BOUNCE_POLL_MS);
    const next = await device.read();
    if (next === last) return { last, still: true };
    last = next;
  }
  return { last, still: false };
}

function bounces(before: string | undefined, after: string | undefined, furthest: number): boolean {
  if (before === undefined || after === undefined || before === after) return false;
  const places = new Map(before.split('\n').map(contentAndPlace));
  const moves: number[] = [];
  for (const [content, [x, y]] of after.split('\n').map(contentAndPlace)) {
    const from = places.get(content);
    const moved = from === undefined ? 0 : Math.max(Math.abs(x - from[0]), Math.abs(y - from[1]));
    if (moved > 0) moves.push(moved);
  }
  return moves.filter((moved) => moved <= furthest).length * 2 > moves.length;
}

function contentAndPlace(line: string): [content: string, place: readonly [x: number, y: number]] {
  const at = line.lastIndexOf('\u0000');
  const [x = 0, y = 0] = line.slice(at + 1).split(',').map(Number);
  return [line.slice(0, at), [x, y]];
}

export function regionSignature(index: readonly ProjectedNode[], region: Rect): string {
  const lines: string[] = [];
  for (const { node } of index) {
    const rect = node.rect;
    if (rect === undefined || (node.role !== undefined && RESTLESS_ROLES.has(node.role))) continue;
    if (rect.x >= region.x + region.width || rect.x + rect.width <= region.x) continue;
    if (rect.y >= region.y + region.height || rect.y + rect.height <= region.y) continue;
    const box = [rect.x, rect.y, rect.width, rect.height].map(Math.round).join(',');
    lines.push([node.role ?? '', node.name ?? '', node.text ?? '', node.value ?? '', node.testId ?? '', box].join('\u0000'));
  }
  return lines.join('\n');
}

export function showsEdge(index: readonly ProjectedNode[], region: Rect, edge: ScrollEdge): boolean | undefined {
  if (edge === 'left' || edge === 'right') return undefined;
  const box = scrollBoxAt(index, centreOf(region), EDGE_DIRECTION[edge]);
  if (box === undefined) return undefined;
  return edge === 'top' ? !box.hiddenAbove : !box.hiddenBelow;
}

export function clipTo(rect: Rect, size: { readonly width: number; readonly height: number }): Rect {
  const x = Math.max(0, rect.x);
  const y = Math.max(0, rect.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(size.width, rect.x + rect.width) - x),
    height: Math.max(0, Math.min(size.height, rect.y + rect.height) - y),
  };
}

export function above(region: Rect, top: number | undefined): Rect {
  if (top === undefined || top >= region.y + region.height) return region;
  return { ...region, height: Math.max(0, top - region.y) };
}
