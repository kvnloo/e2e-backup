/**
 * Touch input for `web({ touchscreen: true })`. A gesture on an element waits
 * for it as Playwright's `tap()` does, with Playwright's own visible, stable,
 * and enabled waits and its scroll into view, then takes the point `tap()`
 * takes and checks that it hits the element in its own document and the
 * element's frame in every document above it. None of that sends input: a
 * Playwright trial action dispatches its input with the page's listeners
 * blocked, which the browser still counts toward a double tap. The gesture
 * then goes out at that point, through Playwright's `touchscreen.tap` for
 * taps and CDP `Input.dispatchTouchEvent` for a finger that holds or moves. A
 * finger that is down when its gesture fails is cancelled, and a failure
 * after input went out is non-retryable `ACTION_MAY_HAVE_COMMITTED`.
 */

import { setTimeout } from 'node:timers/promises';
import type { CDPSession, ElementHandle, Page } from 'playwright-core';
import {
  Deadline,
  EngineError,
  type KeyModifier,
  type Momentum,
  type ScrollDirection,
  type ViewportPoint,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import type { ConnectionBudget } from './operation-budget.ts';
import { heldModifiers, holdsModifier, noteActionKeyDown, noteActionKeyUp } from './held-keys.ts';
import { modifierBits, release, resolveModifier } from './press-character.ts';
import {
  currentViewport,
  isClassified,
  isNavigationRace,
  isPwTimeout,
  nextRenderedFrame,
  swipeDistance,
  targetBoundingBox,
  type ActionTarget,
} from './support.ts';

/** Number of intermediate touch moves for an unpaced touch drag or swipe. */
const DEFAULT_TOUCH_STEPS = 8;

/** Minimum pixel travel needed for Chromium to recognize a pan instead of a tap. */
const MIN_TOUCH_SWIPE_PX = 16;

/** How far a finger moves before Chromium starts to scroll the content under it; the content never makes it up. */
const TOUCH_SLOP_PX = 15;

/**
 * How long a finger whose moves went out together rests before its last
 * moves, until Chromium takes it to have stopped: the speed it lifts with is
 * then read from those last moves alone.
 */
const TOUCH_REST_MS = 60;

/** How long a touch drag holds its finger on the source before it moves, as the mobile engine's iOS drag does (agent-device's `coordinateDragHoldDuration`). */
const DRAG_HOLD_MS = 50;

/** How long before its operation ends a held finger is cancelled: time for the cancel to reach the page. */
const RELEASE_MARGIN_MS = 100;

/** The waits between Playwright's own retries of a pointer action. */
const RETRY_WAITS_MS = [0, 20, 100, 100, 500] as const;

/**
 * How Playwright's retries of a pointer action scroll the element: into view
 * if needed first, then aligned to each edge in turn, so a bar fixed over one
 * part of the viewport stops covering it.
 */
const RETRY_SCROLLS = [undefined, 'end', 'center', 'start'] as const;

/** A point from the top-left corner of an element's padding box, as Playwright's `position` reads it. */
interface Position {
  readonly x: number;
  readonly y: number;
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** An element's geometry in its own frame's viewport. */
interface FrameGeometry {
  readonly box: Rect;
  readonly rects: readonly Rect[];
  /** The border widths Playwright adds to a `position`. */
  readonly border: Position;
  /** The part of the box that shows on screen, when it was asked for. */
  readonly visible: Rect | null;
  /** Whether the element has no box of its own, so its contents' boxes stand in for it. */
  readonly contents: boolean;
}

/** An element's box in the top page's viewport, beside its geometry in its own frame. */
interface Measured {
  readonly top: Rect;
  readonly frame: FrameGeometry;
}

/**
 * Page-side: `element`'s box and client rects in its frame's viewport, its
 * border widths, and, when `withVisible` is set, the part of its box that
 * shows: clipped by every ancestor that clips its overflow, every frame, and
 * the viewport, as the browser's intersection observer reads it. A hidden
 * document runs no observer and shows nothing. A `display: contents` element
 * has no box of its own, so its contents' boxes stand in for it. Null for a
 * detached element.
 */
async function frameGeometry(element: Element, withVisible: boolean): Promise<FrameGeometry | null> {
  if (!element.isConnected) return null;
  const toRect = (rect: DOMRectReadOnly): Rect => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
  const style = getComputedStyle(element);
  const contents = element.ownerDocument.createRange();
  contents.selectNodeContents(element);
  const boxed = style.display === 'contents' ? contents : element;
  const geometry = {
    box: toRect(boxed.getBoundingClientRect()),
    rects: [...boxed.getClientRects()].map(toRect),
    // Read as Playwright reads them for a `position`.
    border: { x: Number.parseInt(style.borderLeftWidth, 10) || 0, y: Number.parseInt(style.borderTopWidth, 10) || 0 },
    contents: boxed === contents,
  };
  if (!withVisible || element.ownerDocument.visibilityState === 'hidden') return { ...geometry, visible: null };
  const visible = await new Promise<Rect | null>((resolve) => {
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      resolve(entry?.isIntersecting === true ? toRect(entry.intersectionRect) : null);
    });
    observer.observe(element);
  });
  return { ...geometry, visible };
}

/** Measures `target` in the top page's viewport and in its own frame. */
async function measure(target: ActionTarget, timeout: number, withVisible = false): Promise<Measured> {
  const [top, frame] = await Promise.all([
    targetBoundingBox(target, timeout),
    target.kind === 'locator'
      ? target.locator.evaluate(frameGeometry, withVisible, { timeout })
      : target.element.evaluate(frameGeometry, withVisible),
  ]);
  if (frame === null) throw new EngineError('NODE_STALE', 'element is detached', { retryable: true });
  const boxless = top === null && frame.contents && frame.rects.length > 0;
  const handle = target.kind === 'locator' ? await target.locator.elementHandle({ timeout }) : target.element;
  try {
    // Playwright measures an element in a frame through the frame's layout, which leaves out a `zoom` on the frame or
    // an element around it, and measures no box for a `display: contents` element, though `tap()` touches its
    // contents. The frame's element maps the frame's viewport to the top page instead, as the frame is drawn, and the
    // contents' boxes are the element's. The document's root element would not: one with no height maps no scale down
    // the page.
    const owner = await handle.ownerFrame();
    const framed = owner !== null && owner.parentFrame() !== null;
    const viewport = (framed && top !== null) || boxless ? await frameViewport(handle) : null;
    if (viewport !== null) {
      const { origin, scale } = viewport;
      return {
        top: { x: origin.x + frame.box.x * scale.x, y: origin.y + frame.box.y * scale.y, width: frame.box.width * scale.x, height: frame.box.height * scale.y },
        frame,
      };
    }
  } finally {
    if (target.kind === 'locator') void handle.dispose().catch(() => undefined);
  }
  if (top === null) throw new EngineError('NOT_ACTIONABLE', 'element is not visible', { retryable: false });
  return { top, frame };
}

/**
 * Where the document `handle` is in shows its viewport in the top page's:
 * the viewport's top-left corner and the scale it is drawn at, as each frame
 * element on the way lays its document out and draws it, its box read in the
 * document it is in. Null for a frame element with no box, or one a
 * transform turns, mirrors, skews, or tilts, which no corner and scale map.
 */
async function frameViewport(handle: ElementHandle<Node>): Promise<{ readonly origin: ViewportPoint; readonly scale: Position } | null> {
  const owner = await handle.ownerFrame();
  if (owner === null || owner.parentFrame() === null) return { origin: { x: 0, y: 0 }, scale: { x: 1, y: 1 } };
  const element = await owner.frameElement();
  try {
    const [box, layout, outer] = await Promise.all([
      element.evaluate((node) => {
        if (!(node instanceof Element)) return null;
        const { x, y, width, height } = node.getBoundingClientRect();
        return { x, y, width, height };
      }),
      element.evaluate(frameLayout),
      frameViewport(element),
    ]);
    if (box === null || layout === null || !layout.exact || outer === null) return null;
    const scale = { x: layout.width > 0 ? box.width / layout.width : 1, y: layout.height > 0 ? box.height / layout.height : 1 };
    return {
      origin: { x: outer.origin.x + (box.x + layout.inset.x * scale.x) * outer.scale.x, y: outer.origin.y + (box.y + layout.inset.y * scale.y) * outer.scale.y },
      scale: { x: scale.x * outer.scale.x, y: scale.y * outer.scale.y },
    };
  } finally {
    void element.dispose().catch(() => undefined);
  }
}

/** The scale between a measured element's box in the top page's viewport and in its own frame. */
function scaleOf({ top, frame }: Measured): Position {
  return { x: frame.box.width > 0 ? top.width / frame.box.width : 1, y: frame.box.height > 0 ? top.height / frame.box.height : 1 };
}

/** Maps a rect in the element's frame to the top page's viewport. */
function toTop(measured: Measured, rect: Rect): Rect {
  const { top, frame } = measured;
  const scale = scaleOf(measured);
  return {
    x: top.x + (rect.x - frame.box.x) * scale.x,
    y: top.y + (rect.y - frame.box.y) * scale.y,
    width: rect.width * scale.x,
    height: rect.height * scale.y,
  };
}

/** Maps a point in the top page's viewport to the element's frame. */
function toFrame(measured: Measured, point: ViewportPoint): ViewportPoint {
  const { top, frame } = measured;
  const scale = scaleOf(measured);
  return { x: frame.box.x + (point.x - top.x) / scale.x, y: frame.box.y + (point.y - top.y) / scale.y };
}

/**
 * The top page's viewport point a Playwright `position` names on a measured
 * element: its box, then its border and the position, in the element's own
 * pixels, which a scaled frame draws scaled.
 */
function pointAt(measured: Measured, position: Position): ViewportPoint {
  const { top, frame } = measured;
  const scale = scaleOf(measured);
  return { x: top.x + (frame.border.x + position.x) * scale.x, y: top.y + (frame.border.y + position.y) * scale.y };
}

/** The Playwright `position` that names a top page's viewport point on a measured element. */
function positionOf(measured: Measured, point: ViewportPoint): Position {
  const { top, frame } = measured;
  const scale = scaleOf(measured);
  return { x: (point.x - top.x) / scale.x - frame.border.x, y: (point.y - top.y) / scale.y - frame.border.y };
}

/**
 * The point Playwright's own `tap()` takes on a measured element: the middle
 * of its first client rect that covers a square pixel of the viewport.
 * Undefined when none does.
 */
function tapPoint(measured: Measured, viewport: ViewportSize): ViewportPoint | undefined {
  for (const rect of measured.frame.rects) {
    const shown = toTop(measured, rect);
    const left = Math.max(0, shown.x);
    const top = Math.max(0, shown.y);
    const right = Math.min(viewport.width, shown.x + shown.width);
    const bottom = Math.min(viewport.height, shown.y + shown.height);
    if (right > left && bottom > top && (right - left) * (bottom - top) > 0.99) {
      return { x: (left + right) / 2, y: (top + bottom) / 2 };
    }
  }
  return undefined;
}

/**
 * Page-side: null when the topmost element at `point` of `element`'s
 * document, followed into open and recorded closed shadow roots, is
 * `element` or inside it, else the reason naming the element in the way. As
 * Playwright's hit-target check reads it, a target inside a button or link
 * is the button or link. A frame the touch passes through is no target of
 * its own: what covers it in the button or link it is in takes the touch,
 * so the point has to hit the frame itself.
 */
function hitBlocker(node: Node, { point, frame }: { readonly point: { readonly x: number; readonly y: number }; readonly frame: boolean }): string | null {
  if (!(node instanceof Element)) return 'element is detached';
  const element = node;
  const target = frame ? element : (element.closest('button, [role=button], a, [role=link]') ?? element);
  const recorded: unknown = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  const closed = recorded instanceof WeakMap ? recorded : undefined;
  const closedRoot = (host: Element | null): ShadowRoot | null => {
    const shadow: unknown = host === null ? undefined : closed?.get(host);
    return shadow instanceof ShadowRoot ? shadow : null;
  };
  // A closed shadow root hides the slot it assigns an element to from `assignedSlot`; its own slots still list it.
  const closedSlot = (slotted: Element): Element | null =>
    [...(closedRoot(slotted.parentElement)?.querySelectorAll('slot') ?? [])].find((slot) => slot.assignedElements().includes(slotted)) ?? null;
  let hit = element.ownerDocument.elementFromPoint(point.x, point.y);
  while (hit !== null) {
    const root = hit.shadowRoot ?? closedRoot(hit);
    if (root === null) break;
    const inner = root.elementFromPoint(point.x, point.y);
    if (inner === null || inner === hit) break;
    hit = inner;
  }
  for (let step: Node | null = hit; step !== null; step = (step instanceof Element ? (step.assignedSlot ?? closedSlot(step)) : null) ?? step.parentNode ?? (step instanceof ShadowRoot ? step.host : null)) {
    if (step === target) return null;
  }
  return `${hit === null ? 'another element' : `<${hit.tagName.toLowerCase()}>`} intercepts pointer events`;
}

/** How an `<iframe>` lays out its document, as read in the document it is in. */
interface FrameLayout {
  /** Where the document starts inside the frame's border box, as Playwright reads it. */
  readonly inset: Position;
  /** The frame's border box before any transform draws it. */
  readonly width: number;
  readonly height: number;
  /**
   * Whether every transform on the frame and the elements above it, as drawn
   * on the screen, only moves the frame and enlarges or shrinks it along each
   * axis, so the box it is drawn in maps each point of its document to one
   * point on screen. A rotation, skew, mirror, or perspective does not; a
   * tilt about the x or y axis with no perspective draws the frame shorter
   * or narrower, and does, and so does a move toward or away from the
   * viewer under a perspective, which only enlarges or shrinks the frame.
   */
  readonly exact: boolean;
}

/** Page-side: how the `<iframe>` `frame` lays out its document (`FrameLayout`); null for a node that is not an element. */
function frameLayout(frame: Node): FrameLayout | null {
  if (!(frame instanceof HTMLElement)) return null;
  const AXES: Readonly<Record<string, string>> = { x: '1,0,0', y: '0,1,0', z: '0,0,1' };
  // A computed value's components, split at the spaces outside parentheses: `calc(10% + 2px) 3px` is two.
  const components = (value: string): string[] => {
    const found: string[] = [];
    let current = '';
    let depth = 0;
    for (const char of value) {
      depth += char === '(' ? 1 : char === ')' ? -1 : 0;
      if (char === ' ' && depth === 0) {
        found.push(current);
        current = '';
      } else {
        current += char;
      }
    }
    return [...found, current];
  };
  const drawnBy = (style: CSSStyleDeclaration): DOMMatrix => {
    const matrix = new DOMMatrix();
    // Only the z offset can change how a perspective draws the element; a percentage offset cannot be read here.
    const offset = style.translate === 'none' ? [] : components(style.translate);
    if (offset[2] !== undefined) matrix.multiplySelf(new DOMMatrix(`translateZ(${offset[2]})`));
    if (style.rotate !== 'none') {
      const parts = components(style.rotate);
      const axis = parts.length === 1 ? AXES['z'] : parts.length === 2 ? AXES[parts[0] ?? ''] : parts.slice(0, 3).join(',');
      matrix.multiplySelf(new DOMMatrix(`rotate3d(${axis ?? '0,0,1'},${parts.at(-1) ?? '0deg'})`));
    }
    if (style.scale !== 'none') {
      const [x = '1', y = x, z = '1'] = components(style.scale);
      matrix.multiplySelf(new DOMMatrix(`scale3d(${x},${y},${z})`));
    }
    if (style.transform !== 'none') matrix.multiplySelf(new DOMMatrix(style.transform));
    return matrix;
  };
  const near = (value: number, to: number): boolean => Math.abs(value - to) < 1e-6;
  const recorded: unknown = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  const closed = recorded instanceof WeakMap ? recorded : undefined;
  // The element above `node` in the tree as drawn: a slotted node's slot, which a closed root's `assignedSlot` hides, then its parent or host.
  const drawnParent = (node: Element): Element | null => {
    const shadow: unknown = node.parentElement === null ? undefined : closed?.get(node.parentElement);
    const slot = node.assignedSlot ?? (shadow instanceof ShadowRoot ? ([...shadow.querySelectorAll('slot')].find((each) => each.assignedElements().includes(node)) ?? null) : null);
    return slot ?? node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null);
  };
  // A box that is not laid out, or an inline box that is not replaced, draws no transform or perspective: the browser ignores both.
  const drawsTransform = (node: Element, style: CSSStyleDeclaration): boolean =>
    style.display !== 'contents' && (style.display !== 'inline' || node === frame || node instanceof SVGElement);
  const inTopLayer = (node: Element): boolean => node.matches(':modal, :popover-open, :fullscreen');
  // Whether a perspective reaches `node`: set on the element above it that draws one, or on the first above a run of
  // such elements that keep their children in their 3D space (`transform-style: preserve-3d`), or in the transform of
  // one of that run. An element in the top layer is drawn apart from the elements above it, so none of theirs reaches it.
  const perspectiveOver = (node: Element): boolean => {
    if (inTopLayer(node)) return false;
    for (let parent = drawnParent(node); parent !== null; parent = drawnParent(parent)) {
      const style = getComputedStyle(parent);
      if (!drawsTransform(parent, style)) continue;
      if (style.perspective !== 'none') return true;
      if (style.transformStyle !== 'preserve-3d' || inTopLayer(parent)) return false;
      if (!near(drawnBy(style).m34, 0)) return true;
    }
    return false;
  };
  // Whether the element above `node` that draws a transform keeps `node` in its 3D space (`transform-style: preserve-3d`).
  const preservedBy = (node: Element): boolean => {
    for (let parent = drawnParent(node); parent !== null; parent = drawnParent(parent)) {
      const style = getComputedStyle(parent);
      if (drawsTransform(parent, style)) return style.transformStyle === 'preserve-3d';
    }
    return false;
  };
  let exact = true;
  // The transforms of a run of elements kept in one 3D space compose before the browser flattens the run into the plane
  // above it: two turns that each only narrow the frame can turn it over together, so the run is checked as one.
  // FIXME: a grouping property on a `preserve-3d` element, such as `overflow: hidden` or `opacity` below 1, flattens
  // it all the same, which its computed `transform-style` does not say: such a run can refuse a frame drawn upright.
  let run = new DOMMatrix();
  // An element in the top layer (a modal dialog, an open popover, a fullscreen element) is drawn by its own transform only: the walk stops there.
  for (let node: Element | null = frame, top = false; node !== null && exact && !top; node = drawnParent(node)) {
    top = inTopLayer(node);
    const style = getComputedStyle(node);
    if (!drawsTransform(node, style)) continue;
    const matrix = drawnBy(style);
    exact = !perspectiveOver(node) || [matrix.m13, matrix.m23, matrix.m31, matrix.m32].every((value) => near(value, 0));
    run = matrix.multiply(run);
    if (!top && preservedBy(node)) continue;
    // The frame lies in the plane z = 0, which a perspective of the run's own (m34) leaves flat unless the run also
    // tilts, which moves x or y into w (m14, m24).
    exact &&= near(run.m12, 0) && near(run.m21, 0) && run.m11 > 0 && run.m22 > 0 && near(run.m14, 0) && near(run.m24, 0);
    run = new DOMMatrix();
  }
  const style = getComputedStyle(frame);
  return {
    inset: {
      x: (Number.parseInt(style.borderLeftWidth, 10) || 0) + (Number.parseInt(style.paddingLeft, 10) || 0),
      y: (Number.parseInt(style.borderTopWidth, 10) || 0) + (Number.parseInt(style.paddingTop, 10) || 0),
    },
    width: frame.offsetWidth,
    height: frame.offsetHeight,
    exact,
  };
}

/**
 * Why a touch at `point` of the top page's viewport would miss `handle`, or
 * undefined when it hits it: the element in its own document, and its frame
 * in every document above, each at the point in that document's viewport, as
 * Playwright checks a pointer action. A frame drawn moved and scaled maps the
 * point through the box it is drawn in; a frame a transform rotates, skews,
 * mirrors, or tilts maps no point to one on screen, and fails the action.
 */
async function hitThroughFrames(handle: ElementHandle<Element>, measured: Measured, point: ViewportPoint, verb: string): Promise<string | undefined> {
  const frames: ElementHandle<Node>[] = [];
  try {
    let frame = await handle.ownerFrame();
    while (frame !== null && frame.parentFrame() !== null) {
      const element = await frame.frameElement();
      frames.push(element);
      frame = frame.parentFrame();
    }
    const layouts = await Promise.all(frames.map((element) => element.evaluate(frameLayout)));
    if (layouts.some((layout) => layout?.exact === false)) {
      throw new EngineError('NOT_ACTIONABLE', `${verb} cannot touch the element: a transform rotates, skews, mirrors, or tilts a frame it is in, so no point of the frame maps to one point of the screen`, { retryable: false });
    }
    const own = await handle.evaluate(hitBlocker, { point: toFrame(measured, point), frame: false });
    if (own !== null) return own;
    // Each frame's element at the point in the viewport of the document it is in, mapped as that document is drawn.
    const viewports = await Promise.all(frames.map((element) => frameViewport(element)));
    for (const [index, element] of frames.entries()) {
      const viewport = viewports[index];
      if (viewport === null || viewport === undefined) return 'its frame is not visible';
      const at = { x: (point.x - viewport.origin.x) / viewport.scale.x, y: (point.y - viewport.origin.y) / viewport.scale.y };
      const blocker = await element.evaluate(hitBlocker, { point: at, frame: true });
      if (blocker !== null) return blocker;
    }
    return undefined;
  } finally {
    for (const element of frames) void element.dispose().catch(() => undefined);
  }
}

/**
 * Scrolls every frame `handle` is inside into view, outermost first: Chromium
 * runs no animation frames in a cross-origin frame off screen, so an element
 * in it never reads as stable, and its own scroll into view waits for that.
 */
async function scrollFramesIntoView(handle: ElementHandle<Element>): Promise<void> {
  const frames: ElementHandle<Node>[] = [];
  try {
    for (let frame = await handle.ownerFrame(); frame !== null && frame.parentFrame() !== null; frame = frame.parentFrame()) {
      frames.unshift(await frame.frameElement());
    }
    for (const element of frames) {
      await element.evaluate((node) => {
        if (node instanceof Element) node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      });
    }
  } finally {
    for (const element of frames) void element.dispose().catch(() => undefined);
  }
}

/** A point the checks passed on an element, and the Playwright `position` that names it there. */
interface CheckedPoint {
  readonly point: ViewportPoint;
  readonly position: Position;
}

/**
 * Where a touch on a measured element goes, from the part of it that shows
 * and the viewport: a point, or why there is none yet.
 */
type PointPicker = (measured: Measured, viewport: ViewportSize) => ViewportPoint | { readonly reason: string };

/**
 * Waits for `target` as Playwright's `tap()` does and returns the top page's
 * viewport point a touch on it takes, sending no input: visible and stable,
 * enabled when `enabled` is set, scrolled into view unless `scroll` is false,
 * and not covered at the point in any document (`hitThroughFrames`). The
 * point is `position` when given, else what `pick` picks from the element
 * measured with the part of it that shows, else the one `tap()` takes. A
 * point that is covered or not there yet is looked for again after
 * Playwright's waits, each retry scrolling the element to another edge,
 * until `deadline`.
 */
export async function actionablePoint(
  target: ActionTarget,
  verb: string,
  page: Page,
  deadline: Deadline,
  signal: AbortSignal,
  options: { readonly enabled: boolean; readonly scroll: boolean; readonly position?: Position; readonly pick?: PointPicker },
): Promise<CheckedPoint> {
  const remaining = (): number => Math.max(1, deadline.remaining());
  let owned: ElementHandle<Element> | undefined;
  try {
    const handle: ElementHandle<Element> = target.kind === 'element' ? target.element : (owned = await target.locator.elementHandle({ timeout: remaining() }));
    const element: ActionTarget = { kind: 'element', element: handle };
    const notActionable = (reason: string): EngineError =>
      new EngineError('NOT_ACTIONABLE', `${verb} did not become actionable in time: ${reason}`, { retryable: false });
    let reason: string | undefined;
    for (let retry = 0; ; retry += 1) {
      if (reason !== undefined) {
        const wait = RETRY_WAITS_MS[Math.min(retry - 1, RETRY_WAITS_MS.length - 1)] ?? 0;
        if (deadline.remaining() <= wait) throw notActionable(reason);
        await setTimeout(wait, undefined, { signal });
      }
      let waiting = 'element is not visible';
      try {
        if (options.scroll && retry === 0) await scrollFramesIntoView(handle);
        await handle.waitForElementState('visible', { timeout: remaining() });
        // Enabled before stable: a control can move as it turns enabled, and the point is read once it holds still.
        waiting = 'element is not enabled';
        if (options.enabled) await handle.waitForElementState('enabled', { timeout: remaining() });
        if (options.scroll) {
          waiting = 'element could not be scrolled into view';
          const block = RETRY_SCROLLS[retry % RETRY_SCROLLS.length];
          if (block === undefined) await handle.scrollIntoViewIfNeeded({ timeout: remaining() });
          else await handle.evaluate((node, edge) => node.scrollIntoView({ block: edge, inline: edge, behavior: 'instant' }), block);
        }
        waiting = 'element is not stable';
        await handle.waitForElementState('stable', { timeout: remaining() });
        // Playwright reads the box in the element's own frame, which stays put while the frame itself moves: inside a
        // frame, the box in the top page's viewport has to hold still over a frame of the top page too. A `display:
        // contents` element has no box, so Playwright finds it stable at once: the box of its contents, where the touch
        // goes, has to hold still.
        const contents = await handle.evaluate((node) => getComputedStyle(node).display === 'contents');
        if (contents || (await handle.ownerFrame()) !== page.mainFrame()) {
          const box = async (): Promise<Rect | null> => (contents ? (await measure(element, remaining())).top : await handle.boundingBox());
          for (let before = await box(); ; ) {
            await page.mainFrame().evaluate(nextRenderedFrame);
            const after = await box();
            if (JSON.stringify(after) === JSON.stringify(before)) break;
            if (deadline.remaining() <= 0) throw notActionable(waiting);
            signal.throwIfAborted();
            before = after;
          }
        }
      } catch (cause) {
        // A wait that runs out on a retry ran out over why the check before it failed; on the first pass, over the wait.
        if (isPwTimeout(cause)) throw notActionable(reason ?? waiting);
        throw cause;
      }
      signal.throwIfAborted();
      // A control can turn disabled while it moves into place: it is touched only if it is still enabled at rest.
      if (options.enabled && !(await handle.isEnabled())) {
        reason = 'element is not enabled';
        continue;
      }
      const measured = await measure(element, remaining(), options.pick !== undefined);
      const { position, pick } = options;
      const picked = position !== undefined
        ? pointAt(measured, position)
        : pick === undefined
          ? tapPoint(measured, await currentViewport(page)) ?? { reason: 'element is outside of the viewport' }
          : pick(measured, await currentViewport(page));
      if ('reason' in picked) {
        reason = picked.reason;
        continue;
      }
      reason = await hitThroughFrames(handle, measured, picked, verb);
      if (reason === undefined) return { point: picked, position: positionOf(measured, picked) };
    }
  } finally {
    void owned?.dispose().catch(() => undefined);
  }
}

/** Opens a CDP session on `page`, runs `fn`, and detaches in `finally`. */
async function withTouchCdp<T>(page: Page, signal: AbortSignal, fn: (cdp: CDPSession) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const cdp = await page.context().newCDPSession(page);
  try {
    return await fn(cdp);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/**
 * Dispatches one CDP touch event with the modifiers the test holds on `page`
 * as it goes out; `touchEnd` and `touchCancel` carry no active touch points.
 */
async function sendTouch(page: Page, cdp: CDPSession, type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', point?: ViewportPoint): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', { type, modifiers: modifierBits(heldModifiers(page)), touchPoints: point === undefined ? [] : [point] });
}

/** Wraps a failure that happened after touch input was already sent, leaving aborts and already-classified errors intact. */
function postDispatchError(verb: string, cause: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return cause;
  if (isClassified(cause)) return cause;
  return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${verb} failed after touch input was dispatched`, {
    retryable: false,
    cause,
  });
}

/**
 * Puts one finger down at `at`, runs `gesture` while it is down with `move`
 * to move it, and lifts it. Every event reports the modifiers the test holds
 * when it goes out, as a real device does. The finger counts as down once its `touchStart` is
 * sent, since a rejected send may still have reached the page: any failure
 * from then on cancels the touch.
 */
async function withFingerDown(
  page: Page,
  verb: string,
  at: ViewportPoint,
  signal: AbortSignal,
  gesture: (move: (point: ViewportPoint) => Promise<void>) => Promise<void>,
): Promise<void> {
  await withTouchCdp(page, signal, async (cdp) => {
    signal.throwIfAborted();
    if (page.isClosed()) throw new EngineError('NOT_ACTIONABLE', `${verb} found its tab closed before the finger went down`, { retryable: false });
    try {
      await sendTouch(page, cdp, 'touchStart', at);
      await gesture((point) => sendTouch(page, cdp, 'touchMove', point));
      signal.throwIfAborted();
      await sendTouch(page, cdp, 'touchEnd');
    } catch (cause) {
      await sendTouch(page, cdp, 'touchCancel').catch(() => undefined);
      throw postDispatchError(verb, cause, signal);
    }
  });
}

/**
 * Holds `modifiers` while `input` runs. One the test already holds
 * (`screen.keyboard.down()`) is neither pressed again nor released, and nor
 * is one the test presses while the action runs: it stays the test's. The
 * others are released, last first, each attempted whatever the others do; a
 * modifier that fails to release fails the action. A tab
 * closed before the first press took no input, and one closed after a press
 * went out took this action's input, whatever failed next.
 */
export async function withModifiers<T>(
  page: Page,
  modifiers: readonly KeyModifier[] | undefined,
  verb: string,
  signal: AbortSignal,
  input: () => Promise<T>,
): Promise<T> {
  const held: KeyModifier[] = [];
  // Noted up before the keys go out, as each was noted down; one the test pressed meanwhile stays down.
  const releaseOwn = (): Promise<void> => {
    for (const modifier of held) noteActionKeyUp(page, modifier);
    return release(page, held.filter((modifier) => !holdsModifier(page, modifier)));
  };
  let result: T;
  try {
    // `ControlOrMeta` names Meta or Control: a key named twice goes down once.
    for (const modifier of new Set((modifiers ?? []).map(resolveModifier))) {
      if (holdsModifier(page, modifier)) continue;
      signal.throwIfAborted();
      if (held.length === 0 && page.isClosed()) throw new EngineError('NOT_ACTIONABLE', `${verb} found its tab closed before the first key went down`, { retryable: false });
      // Noted first: a press that fails may still have reached the page.
      held.push(modifier);
      noteActionKeyDown(page, modifier);
      await page.keyboard.down(modifier);
    }
    signal.throwIfAborted();
    result = await input();
  } catch (cause) {
    await releaseOwn().catch(() => undefined);
    // A key that went down is input the page took: a tab its handler closed was closed by this action, though what
    // failed next, such as a tap that found the tab gone, reports that nothing was sent.
    if (held.length > 0 && page.isClosed() && !signal.aborted) {
      throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `${verb} failed after a modifier went down and its tab closed`, { retryable: false, cause });
    }
    throw cause;
  }
  await releaseOwn().catch((cause: unknown) => {
    throw postDispatchError(verb, cause, signal);
  });
  return result;
}

/**
 * Sends `count` touch taps at one viewport point. A failure once a tap may
 * have gone out is non-retryable `ACTION_MAY_HAVE_COMMITTED`, so the runner
 * never repeats a committed touch, and a tab that a tap closed counts as
 * done; a tab that closed before the first tap took no input.
 */
export async function tapTouchPoints(page: Page, point: ViewportPoint, count: number, verb: string, signal: AbortSignal): Promise<void> {
  for (let tapped = 0; tapped < count; tapped += 1) {
    signal.throwIfAborted();
    if (tapped === 0 && page.isClosed()) {
      throw new EngineError('NOT_ACTIONABLE', `${verb} found its tab closed before the first tap`, { retryable: false });
    }
    try {
      await page.touchscreen.tap(point.x, point.y);
    } catch (cause) {
      throw postDispatchError(verb, cause, signal);
    }
  }
}

/**
 * Holds a single touch point at `at` for `durationMs` and then releases it,
 * never past `deadline`: a hold the deadline cuts short is cancelled
 * `RELEASE_MARGIN_MS` before it, so the touch is over when the step fails.
 */
export async function performTouchLongPress(page: Page, at: ViewportPoint, durationMs: number, deadline: Deadline, signal: AbortSignal): Promise<void> {
  await withFingerDown(page, 'longPress', at, signal, async () => {
    const held = Math.min(durationMs, Math.max(0, deadline.remaining() - RELEASE_MARGIN_MS));
    await setTimeout(held, undefined, { signal });
    if (held < durationMs) {
      throw new EngineError('OPERATION_TIMEOUT', `the touch was cancelled after ${Math.round(held)}ms of ${durationMs}ms: the step's timeout ran out`, {
        retryable: false,
      });
    }
  });
}

/**
 * Drags a single touch point from `start` to `end`: down, held for `holdMs`
 * when given, moved, and lifted. Moves paced over `durationMs` go out one by
 * one at their times. Unpaced moves go out together, so the browser reads
 * them as one jump with no speed to predict from, then the finger rests
 * `TOUCH_REST_MS` and makes its last move; one that does not `settle` makes
 * its last two moves after the rest and flings from them. The finger is cancelled `RELEASE_MARGIN_MS` before
 * `deadline` if it is still down, and the gesture fails with `OPERATION_TIMEOUT`. `verb` names the gesture in its errors.
 */
async function performTouchDrag(
  page: Page,
  verb: string,
  start: ViewportPoint,
  end: ViewportPoint,
  options: {
    readonly deadline: Deadline;
    readonly signal: AbortSignal;
    readonly holdMs?: number;
    readonly durationMs?: number;
    readonly settle?: boolean;
  },
): Promise<void> {
  const { deadline, signal, holdMs, durationMs, settle = false } = options;
  const bound = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, deadline.remaining() - RELEASE_MARGIN_MS))]);
  await withFingerDown(page, verb, start, signal, async (move) => {
    try {
      if (holdMs !== undefined) await setTimeout(holdMs, undefined, { signal: bound });
      const steps = durationMs === undefined ? DEFAULT_TOUCH_STEPS : Math.max(2, Math.round(durationMs / 16));
      const at = (step: number): ViewportPoint => ({
        x: start.x + ((end.x - start.x) * step) / steps,
        y: start.y + ((end.y - start.y) * step) / steps,
      });
      if (durationMs === undefined) {
        // FIXME: a move that scrolls is answered with the page's next frame. When each move waits for its answer, each lands in
        // its own frame, and Chromium's scroll prediction (its ResamplingScrollEvents feature) scrolls a page with no touch
        // listener that blocks scrolling half a move further than the finger went, and never takes it back. Sent together,
        // the moves are read as one jump, and a fling from a jump can run backwards, so the finger rests before its last move.
        const moves = Array.from({ length: steps - 1 }, (_, index) => at(index + 1));
        const last = settle ? undefined : moves.pop();
        bound.throwIfAborted();
        await Promise.all(moves.map(move));
        await setTimeout(TOUCH_REST_MS, undefined, { signal: bound });
        if (last !== undefined) await move(last);
        // FIXME: Chromium drops a move to where the finger already is, so the last move after the rest goes somewhere.
        await move(end);
      } else {
        const startedAt = performance.now();
        for (let step = 1; step <= steps; step += 1) {
          await setTimeout(Math.max(0, startedAt + (durationMs * step) / steps - performance.now()), undefined, { signal: bound });
          await move(at(step));
        }
      }
      bound.throwIfAborted();
    } catch (cause) {
      // The finger is cancelled when the step's time is nearly gone, so a cut-short gesture names the timeout, not a failed input.
      if (bound.aborted && !signal.aborted) {
        throw new EngineError('OPERATION_TIMEOUT', `the touch was cancelled before ${verb} ended: the step's timeout ran out`, { retryable: false, cause });
      }
      throw cause;
    }
  });
}

/** Swipes along an explicit path from `start` to `end`, refusing paths shorter than `MIN_TOUCH_SWIPE_PX` before touching down. */
export async function performTouchPathSwipe(
  page: Page,
  start: ViewportPoint,
  end: ViewportPoint,
  options: { readonly deadline: Deadline; readonly signal: AbortSignal; readonly durationMs?: number },
): Promise<void> {
  if (Math.hypot(end.x - start.x, end.y - start.y) < MIN_TOUCH_SWIPE_PX) {
    throw new EngineError('NOT_ACTIONABLE', 'the requested touch swipe path is too short for the browser to read as a pan', {
      retryable: false,
    });
  }
  await performTouchDrag(page, 'swipe', start, end, options);
}

/**
 * Drags one target onto another with a touch, as XCUITest's
 * `press(forDuration:thenDragTo:)` does: the source is scrolled into view and
 * checked, then the destination is checked where it is, since a finger that
 * holds the source cannot scroll to it. Both points must be on screen and hit
 * their elements before the finger goes down; it then holds `DRAG_HOLD_MS`,
 * moves to the destination, and lifts.
 */
export async function performTouchElementDrag(
  page: Page,
  source: ActionTarget,
  destination: ActionTarget,
  operation: ConnectionBudget,
): Promise<void> {
  const { signal } = operation;
  const deadline = new Deadline(operation.timeoutMs);
  const from = await actionablePoint(source, 'dragTo', page, deadline, signal, { enabled: true, scroll: true });
  const to = await actionablePoint(destination, 'dragTo', page, deadline, signal, { enabled: false, scroll: false });
  // The destination's checks can outlast a layout that moved or covered the source: the finger must land where the source was checked.
  const again = await actionablePoint(source, 'dragTo', page, deadline, signal, { enabled: true, scroll: false, position: from.position });
  if (Math.abs(again.point.x - from.point.x) >= 1 || Math.abs(again.point.y - from.point.y) >= 1) {
    throw new EngineError('NOT_ACTIONABLE', 'dragTo source moved while its destination was checked', { retryable: false });
  }
  signal.throwIfAborted();
  await performTouchDrag(page, 'dragTo', from.point, to.point, { holdMs: DRAG_HOLD_MS, deadline, signal });
}

/** Drags a single touch point between two viewport points, holding `DRAG_HOLD_MS` before it moves, as an element drag does. */
export async function performTouchPointDrag(page: Page, start: ViewportPoint, end: ViewportPoint, operation: ConnectionBudget): Promise<void> {
  await performTouchDrag(page, 'dragTo', start, end, { holdMs: DRAG_HOLD_MS, deadline: new Deadline(operation.timeoutMs), signal: operation.signal });
}

/**
 * Where a swipe that moves `distance` in `direction` starts inside `area`:
 * half the distance back from its centre, the way the finger comes from, and
 * a pixel inside its edges.
 */
function swipeStart(area: Rect, direction: ScrollDirection, distance: number): ViewportPoint {
  const [dx, dy] = fingerDirection(direction);
  const inside = (value: number, from: number, extent: number): number => Math.min(from + extent - 1, Math.max(from + 1, value));
  return {
    x: inside(area.x + area.width / 2 - (dx * distance) / 2, area.x, area.width),
    y: inside(area.y + area.height / 2 - (dy * distance) / 2, area.y, area.height),
  };
}

/** Where a swipe from `start` that moves `distance` in `direction` ends: as far as fits inside the viewport. */
function swipeEnd(start: ViewportPoint, direction: ScrollDirection, distance: number, viewport: ViewportSize): ViewportPoint {
  const [dx, dy] = fingerDirection(direction);
  return {
    x: Math.min(viewport.width - 1, Math.max(1, start.x + dx * distance)),
    y: Math.min(viewport.height - 1, Math.max(1, start.y + dy * distance)),
  };
}

/** How far a finger travels to scroll the content under it as far as a wheel swipe of `extent` scrolls it (`swipeDistance`). */
function touchTravel(extent: number, momentum: Momentum): number {
  return swipeDistance(extent, momentum) + TOUCH_SLOP_PX;
}

/** The way a finger moves to scroll the content under it in `direction`: the other way. */
function fingerDirection(direction: ScrollDirection): [number, number] {
  switch (direction) {
    case 'down':
      return [0, -1];
    case 'up':
      return [0, 1];
    case 'right':
      return [-1, 0];
    case 'left':
      return [1, 0];
  }
}

/**
 * Swipes one finger from `start` to `end`, then waits a frame for the scroll
 * to render. A swipe that is not `fast` rests before its last move, so the
 * content stops where the finger did and scrolls as far as it moved; a `fast`
 * one makes its last two moves after the rest, and the content flings on. A path too short for
 * Chromium to read as a pan is refused with `refusal` before any input.
 */
async function swipeAlong(
  page: Page,
  start: ViewportPoint,
  end: ViewportPoint,
  momentum: Momentum,
  operation: { readonly deadline: Deadline; readonly signal: AbortSignal },
  refusal: string,
): Promise<void> {
  if (Math.hypot(end.x - start.x, end.y - start.y) < MIN_TOUCH_SWIPE_PX) {
    throw new EngineError('NOT_ACTIONABLE', refusal, { retryable: false });
  }
  await performTouchDrag(page, 'swipe', start, end, { ...operation, settle: momentum !== 'fast' });
  await page.evaluate(nextRenderedFrame).catch((cause: unknown) => {
    // A swipe whose touch took the page to another document is done: the frame it waited for belonged to the old one.
    if (!page.isClosed() && isNavigationRace(cause)) return;
    throw postDispatchError('swipe', cause, operation.signal);
  });
}

/**
 * Swipes the viewport so content scrolls in `direction`, the finger moving
 * the other way: as far as a wheel swipe scrolls (`swipeDistance` of the
 * viewport), centred on it, or as far as fits for a `fast` one.
 */
export async function performTouchViewportSwipe(page: Page, direction: ScrollDirection, momentum: Momentum, operation: ConnectionBudget): Promise<void> {
  const viewport = await currentViewport(page);
  const distance = touchTravel(direction === 'up' || direction === 'down' ? viewport.height : viewport.width, momentum);
  const start = swipeStart({ x: 0, y: 0, ...viewport }, direction, distance);
  await swipeAlong(
    page,
    start,
    swipeEnd(start, direction, distance, viewport),
    momentum,
    { deadline: new Deadline(operation.timeoutMs), signal: operation.signal },
    'not enough visible room in the viewport for a touch swipe',
  );
}

/** Swipes starting at `at` so content under `at` scrolls in `direction`, as far as a wheel swipe at a point scrolls. */
export async function performTouchPointSwipe(
  page: Page,
  at: ViewportPoint,
  direction: ScrollDirection,
  momentum: Momentum,
  operation: ConnectionBudget,
): Promise<void> {
  const viewport = await currentViewport(page);
  const distance = touchTravel(direction === 'up' || direction === 'down' ? viewport.height : viewport.width, momentum);
  await swipeAlong(
    page,
    at,
    swipeEnd(at, direction, distance, viewport),
    momentum,
    { deadline: new Deadline(operation.timeoutMs), signal: operation.signal },
    'not enough room from the starting point to pan in that direction',
  );
}

/**
 * Swipes over `target` so its content scrolls in `direction`, as far as a
 * wheel swipe over it scrolls (`swipeDistance` of its box). The finger starts
 * on the part of the target that shows, which `actionablePoint` reads again
 * until the target is in view, stable, has room for a pan there, and nothing
 * covers the start; it may leave the target as it moves, but not the
 * viewport.
 */
export async function performTouchElementSwipe(
  page: Page,
  target: ActionTarget,
  direction: ScrollDirection,
  momentum: Momentum,
  operation: ConnectionBudget,
): Promise<void> {
  const { signal } = operation;
  const deadline = new Deadline(operation.timeoutMs);
  const vertical = direction === 'up' || direction === 'down';
  const refusal = 'not enough visible room in the element for a touch swipe';
  let path: { readonly start: ViewportPoint; readonly end: ViewportPoint } | undefined;
  await actionablePoint(target, 'swipe', page, deadline, signal, {
    enabled: false,
    scroll: true,
    pick: (measured, viewport) => {
      path = undefined;
      const { visible } = measured.frame;
      if (visible === null) return { reason: 'element is outside of the viewport' };
      const distance = touchTravel(vertical ? measured.top.height : measured.top.width, momentum);
      const start = swipeStart(toTop(measured, visible), direction, distance);
      const end = swipeEnd(start, direction, distance, viewport);
      if (Math.hypot(end.x - start.x, end.y - start.y) < MIN_TOUCH_SWIPE_PX) return { reason: refusal };
      path = { start, end };
      return start;
    },
  });
  if (path === undefined) throw new EngineError('NOT_ACTIONABLE', refusal, { retryable: false });
  await swipeAlong(page, path.start, path.end, momentum, { deadline, signal }, refusal);
}
