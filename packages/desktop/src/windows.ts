import { EngineError, FIRST_SCREEN, TestError } from '@e2e-dev/core/engine';
import type { RawWindow } from './driver.ts';
import type { ProjectedScreen, Rect } from './nodes.ts';

export function byPreference(windows: readonly RawWindow[], exclude?: ReadonlySet<string>, keep?: string, maxDepth?: number): RawWindow[] {
  const sheets = attachedSheetIds(windows, keep, maxDepth);
  const excluded = (window: RawWindow): boolean => window.id !== keep && (sheets.has(window.id) || exclude?.has(window.id) === true);
  const byId = new Map<string, RawWindow>();
  for (const window of windows) byId.set(window.id, window);
  const focusedOwners = new Set<string>();
  for (const window of windows) {
    if (window.system === true || !excluded(window) || window.is_focused !== true) continue;
    let parentId = window.parent_id;
    const seen = new Set<string>([window.id]);
    while (parentId !== undefined && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (parent === undefined || parent.system === true) break;
      if (!excluded(parent)) {
        focusedOwners.add(parent.id);
        break;
      }
      parentId = parent.parent_id;
    }
  }
  const rank = (window: RawWindow): number => {
    if (window.sheet_focused === true || focusedOwners.has(window.id)) return 0;
    if (window.is_focused === true) return 1;
    if (window.is_main === true) return 2;
    return window.visible !== false ? 3 : 4;
  };
  return windows.filter((window) => window.system !== true && !excluded(window)).toSorted((a, b) => rank(a) - rank(b));
}

function isReadable(window: RawWindow): boolean {
  return window.system !== true && window.accessible !== false;
}

function usableRect(rect: Rect | undefined): rect is Rect {
  return rect !== undefined && rect.width > 0 && rect.height > 0;
}

const SHEET_BOUNDS_TOLERANCE = 4;

function nearlySameRect(a: Rect, b: Rect): boolean {
  return (
    Math.abs(a.x - b.x) <= SHEET_BOUNDS_TOLERANCE &&
    Math.abs(a.y - b.y) <= SHEET_BOUNDS_TOLERANCE &&
    Math.abs(a.width - b.width) <= SHEET_BOUNDS_TOLERANCE &&
    Math.abs(a.height - b.height) <= SHEET_BOUNDS_TOLERANCE
  );
}

function attachedSheetIds(windows: readonly RawWindow[], keep?: string, maxDepth?: number): ReadonlySet<string> {
  const readableIds = new Set<string>();
  for (const window of windows) {
    if (isReadable(window)) readableIds.add(window.id);
  }
  const sheets = new Set<string>();
  for (const window of windows) {
    const withinDepth = maxDepth === undefined || window.parent_depth === undefined || window.parent_depth <= maxDepth;
    if (withinDepth && window.parent_id !== undefined && window.parent_id !== window.id && window.id !== keep && readableIds.has(window.parent_id)) {
      sheets.add(window.id);
    }
    if (
      isReadable(window) &&
      window.sheet_focused === true &&
      window.sheet_id !== undefined &&
      window.sheet_id !== window.id &&
      window.sheet_id !== keep
    ) {
      sheets.add(window.sheet_id);
    }
  }
  return sheets;
}

export interface PointWindow {
  readonly id: string;
  readonly sheet: string | undefined;
}

export function pointIn(screen: ProjectedScreen): PointWindow | undefined {
  return screen.windowId === undefined ? undefined : { id: screen.windowId, sheet: screen.sheet };
}

export type CallWindow = { readonly kind: 'active' } | { readonly kind: 'window'; readonly id: string } | { readonly kind: 'pendingFirst' };

export class PointWindows {
  private active: PointWindow | undefined;
  private readonly named = new Map<string, string | undefined>();

  taken(call: CallWindow, point: PointWindow | undefined): void {
    if (call.kind === 'active') this.active = point;
    else if (point !== undefined) this.named.set(point.id, point.sheet);
  }

  observed(call: CallWindow): PointWindow | undefined {
    switch (call.kind) {
      case 'active':
        return this.active;
      case 'window':
        return this.named.has(call.id) ? { id: call.id, sheet: this.named.get(call.id) } : undefined;
      case 'pendingFirst':
        return undefined;
    }
  }

  forgetActive(): void {
    this.active = undefined;
  }

  keep(open: ReadonlySet<string>): void {
    for (const id of this.named.keys()) if (!open.has(id)) this.named.delete(id);
  }

  clear(): void {
    this.active = undefined;
    this.named.clear();
  }
}

export const UNKNOWN_SHEET = '?';

export function sheetKey(window: RawWindow): string | undefined {
  if (window.sheet_focused !== true) return undefined;
  return window.sheet_id ?? UNKNOWN_SHEET;
}

export function sheetChange(before: string | undefined, now: string | undefined): string | undefined {
  if (before === now && before !== UNKNOWN_SHEET) return undefined;
  if (before === undefined) return 'a sheet opened over the window';
  if (now === undefined) return 'the sheet the point was taken on closed';
  return 'another sheet took the place of the one the point was taken on';
}

export const UNREADABLE = new Error('no window of the app could be read');

export function lockedScreen(appName: string | undefined): EngineError {
  return new EngineError('ENGINE_FAILURE', `the screen is locked, so no window of ${appName ?? 'the app'} can be read through accessibility; unlock it and run again`, { retryable: false });
}

export interface ScreenLock {
  locked(): boolean;
  appName(): string | undefined;
}

export type WindowListing = 'lenient' | 'appMustRun' | 'whileRunning';

export function closedWindow(screen: string): TestError {
  return new TestError('ACTION_FAILED', `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`);
}

export class OpenWindows {
  private first: string | undefined;
  private missingFirst: string | undefined;
  private readonly ranks = new Map<string, number>();
  /** Attached sheets seen via `sheet_focused`/`sheet_id` without native `parent_id`, kept across focus moves while the parent stays open and the sheet stays in place. */
  private readonly attached = new Map<string, { readonly parentId: string; readonly bounds?: Rect }>();
  private rank = 0;

  constructor(
    private readonly lock: ScreenLock,
    private readonly maxDepth?: number,
  ) {}

  reset(): void {
    this.first = undefined;
    this.missingFirst = undefined;
    this.ranks.clear();
    this.attached.clear();
  }

  launched(id: string): void {
    this.first = id;
    this.missingFirst = undefined;
  }

  attachedIds(windows: readonly RawWindow[], keep?: string): ReadonlySet<string> {
    const sheets = new Set(attachedSheetIds(windows, keep, this.maxDepth));
    if (this.first !== undefined) sheets.delete(this.first);
    const byId = new Map<string, RawWindow>();
    for (const window of windows) byId.set(window.id, window);
    for (const window of windows) {
      if (!isReadable(window) || window.sheet_focused !== true || window.sheet_id === undefined || window.sheet_id === window.id) continue;
      const child = byId.get(window.sheet_id);
      if (child === undefined) continue;
      // When the driver reports native `parent_id`, rely on it statelessly so in-place detachment clears immediately.
      if (child.parent_id !== undefined) {
        this.attached.delete(child.id);
        continue;
      }
      const bounds = usableRect(child.bounds) ? child.bounds : undefined;
      this.attached.set(child.id, { parentId: window.id, ...(bounds === undefined ? {} : { bounds }) });
    }
    for (const [childId, entry] of this.attached) {
      const parent = byId.get(entry.parentId);
      const child = byId.get(childId);
      if (parent === undefined || !isReadable(parent) || child === undefined) {
        this.attached.delete(childId);
        continue;
      }
      if (child.is_focused === true && parent.is_focused !== true) {
        this.attached.delete(childId);
        continue;
      }
      if (entry.bounds !== undefined && usableRect(child.bounds) && !nearlySameRect(entry.bounds, child.bounds)) {
        this.attached.delete(childId);
        continue;
      }
      if (childId !== keep && childId !== this.first) sheets.add(childId);
    }
    return sheets;
  }

  see(windows: readonly RawWindow[], keep?: string): void {
    if (windows.every((window) => window.system === true)) {
      if ((this.first !== undefined || this.ranks.size > 0) && !this.lock.locked()) this.reset();
      return;
    }
    const sheets = this.attachedIds(windows, keep);
    const rawOpen = new Set(windows.map((window) => window.id));
    const topLevel = windows.filter((window) => !sheets.has(window.id));
    const open = new Set(topLevel.map((window) => window.id));
    for (const id of this.ranks.keys()) if (!open.has(id)) this.ranks.delete(id);
    const fresh = topLevel.filter((window) => !this.ranks.has(window.id)).toSorted((a, b) => Number(a.id) - Number(b.id) || 0);
    for (const window of fresh) this.ranks.set(window.id, (this.rank += 1));
    // Track launch-window closure from the raw window listing so temporary attachment never invalidates `FIRST_SCREEN`.
    if (this.first !== undefined && !rawOpen.has(this.first)) {
      this.missingFirst = this.first;
      this.first = undefined;
    }
    if (this.missingFirst !== undefined) {
      if (open.has(this.missingFirst) && topLevel.some((window) => window.id === this.missingFirst && isReadable(window))) {
        this.first = this.missingFirst;
        this.missingFirst = undefined;
      } else if (!topLevel.some(isReadable) && !this.lock.locked()) {
        this.missingFirst = undefined;
      }
      return;
    }
    this.first ??= byPreference(windows, sheets, keep, this.maxDepth).find(isReadable)?.id;
  }

  get firstId(): string | undefined {
    return this.first;
  }

  resolve(screen: string | undefined, windows: readonly RawWindow[]): CallWindow {
    if (screen === undefined) return { kind: 'active' };
    if (screen === FIRST_SCREEN && this.first === undefined) {
      if (this.missingFirst !== undefined) throw closedWindow(screen);
      return { kind: 'pendingFirst' };
    }
    const id = screen === FIRST_SCREEN ? this.first : screen;
    if (id !== undefined && windows.some((window) => window.id === id)) return { kind: 'window', id };
    if (this.lock.locked()) throw lockedScreen(this.lock.appName());
    throw closedWindow(screen);
  }

  inOrder(windows: readonly RawWindow[], keep?: string): RawWindow[] {
    const sheets = this.attachedIds(windows, keep);
    const rank = (window: RawWindow): number => (window.id === this.first ? 0 : (this.ranks.get(window.id) ?? Number.MAX_SAFE_INTEGER));
    return windows.filter((window) => isReadable(window) && !sheets.has(window.id)).toSorted((a, b) => rank(a) - rank(b));
  }
}
