import { EngineError, FIRST_SCREEN, TestError, type SemanticNode } from '@e2e-dev/core/engine';
import type { RawWindow } from './driver.ts';
import type { ProjectedScreen, Rect } from './nodes.ts';

export function byPreference(windows: readonly RawWindow[], exclude?: ReadonlySet<string>): RawWindow[] {
  const sheets = attachedSheetIds(windows);
  const rank = (window: RawWindow): number => {
    if (window.sheet_focused === true) return 0;
    if (window.is_focused === true) return 1;
    if (window.is_main === true) return 2;
    return window.visible !== false ? 3 : 4;
  };
  return windows
    .filter((window) => window.system !== true && !sheets.has(window.id) && !exclude?.has(window.id))
    .toSorted((a, b) => rank(a) - rank(b));
}

function isReadable(window: RawWindow): boolean {
  return window.system !== true && window.accessible !== false;
}

function usableRect(rect: Rect | undefined): rect is Rect {
  return rect !== undefined && rect.width > 0 && rect.height > 0;
}

function attachedSheetIds(windows: readonly RawWindow[]): ReadonlySet<string> {
  const readableIds = new Set<string>();
  for (const window of windows) {
    if (isReadable(window)) readableIds.add(window.id);
  }
  const sheets = new Set<string>();
  for (const window of windows) {
    if (window.parent_id !== undefined && window.parent_id !== window.id && readableIds.has(window.parent_id)) {
      sheets.add(window.id);
    }
    if (isReadable(window) && window.sheet_focused === true && window.sheet_id !== undefined && window.sheet_id !== window.id) {
      sheets.add(window.sheet_id);
    }
  }
  return sheets;
}

const INLINED_DIALOG_ROLES = new Set(['dialog', 'alertdialog']);

const INLINED_BOUNDS_TOLERANCE = 4;

export interface InlinedWindow {
  readonly id: string;
  readonly bounds?: Rect;
  readonly viaSheet: boolean;
}

export function inlinedWindows(screen: ProjectedScreen, windows: readonly RawWindow[]): readonly InlinedWindow[] {
  if (screen.windowId === undefined) return [];
  const candidates = windows.filter((window) => window.id !== screen.windowId);
  if (candidates.length === 0) return [];

  const matched = new Map<string, InlinedWindow>();
  const dialogs = collectDialogs(screen.root).map((dialog) => ({
    name: dialog.name?.trim(),
    bounds: usableRect(dialog.rect)
      ? {
          x: screen.window.x + dialog.rect.x,
          y: screen.window.y + dialog.rect.y,
          width: dialog.rect.width,
          height: dialog.rect.height,
        }
      : undefined,
  }));
  const claimedDialogs = new Set<number>();

  let sheetMatchedById = false;
  if (screen.sheet !== undefined && screen.sheet !== UNKNOWN_SHEET) {
    const exact = candidates.find((window) => window.id === screen.sheet);
    if (exact !== undefined) {
      sheetMatchedById = true;
      const exactBounds = usableRect(exact.bounds) ? exact.bounds : undefined;
      matched.set(exact.id, { id: exact.id, ...(exactBounds === undefined ? {} : { bounds: exactBounds }), viaSheet: true });
      const dialogIndex =
        exactBounds !== undefined
          ? dialogs.findIndex((dialog) => dialog.bounds !== undefined && nearlySameRect(dialog.bounds, exactBounds))
          : dialogs.length === 1
            ? 0
            : -1;
      if (dialogIndex >= 0) claimedDialogs.add(dialogIndex);
    }
  }

  if (dialogs.length === 0) return [...matched.values()];

  // 2. Geometry match: pair each unclaimed dialog with usable bounds to at most one matching candidate.
  for (let index = 0; index < dialogs.length; index += 1) {
    if (claimedDialogs.has(index)) continue;
    const dialogBounds = dialogs[index]?.bounds;
    if (dialogBounds === undefined) continue;
    const match = candidates.find((window) => !matched.has(window.id) && usableRect(window.bounds) && nearlySameRect(dialogBounds, window.bounds));
    if (match !== undefined) {
      claimedDialogs.add(index);
      matched.set(match.id, { id: match.id, bounds: dialogBounds, viaSheet: screen.sheet !== undefined });
    }
  }

  // 3. Title fallback: only when a sheet is focused, was not matched by exact sheet_id,
  // usable geometry is missing on at least one side, and the title matches one candidate uniquely.
  if (screen.sheet !== undefined && !sheetMatchedById) {
    for (let index = 0; index < dialogs.length; index += 1) {
      if (claimedDialogs.has(index)) continue;
      const dialog = dialogs[index];
      if (dialog === undefined || dialog.name === undefined || dialog.name === '') continue;
      const eligible = candidates.filter((window) => {
        if (matched.has(window.id)) return false;
        if (window.title?.trim() !== dialog.name) return false;
        const hasWindowBounds = usableRect(window.bounds);
        // Both sides had usable bounds and already disagreed in step 2: never hide a window with contradictory geometry.
        if (hasWindowBounds && dialog.bounds !== undefined) return false;
        if (hasWindowBounds && usableRect(screen.window) && !rectsOverlap(window.bounds, screen.window)) return false;
        return true;
      });
      if (eligible.length === 1 && eligible[0] !== undefined) {
        claimedDialogs.add(index);
        const only = eligible[0];
        const bounds = usableRect(only.bounds) ? only.bounds : undefined;
        matched.set(only.id, { id: only.id, ...(bounds === undefined ? {} : { bounds }), viaSheet: true });
      }
    }
  }

  return [...matched.values()];
}

/**
 * Whether a previously recorded inlined-window relationship still holds in the
 * current window listing: invalidated if the child took focus independently
 * without its parent holding focus, moved or resized away from the recorded
 * dialog bounds, or (when no bounds were recorded) the parent no longer holds
 * a focused sheet.
 */
export function stillInlined(entry: InlinedWindow, parent: RawWindow, child: RawWindow): boolean {
  if (child.is_focused === true && parent.is_focused !== true) return false;
  if (entry.bounds !== undefined) {
    if (usableRect(child.bounds) && !nearlySameRect(entry.bounds, child.bounds)) return false;
    return true;
  }
  return entry.viaSheet && parent.sheet_focused === true;
}

function collectDialogs(root: SemanticNode): SemanticNode[] {
  const found: SemanticNode[] = [];
  const walk = (node: SemanticNode): void => {
    if (node.role !== undefined && INLINED_DIALOG_ROLES.has(node.role)) found.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  for (const child of root.children ?? []) walk(child);
  return found;
}

function nearlySameRect(a: Rect, b: Rect): boolean {
  return (
    Math.abs(a.x - b.x) <= INLINED_BOUNDS_TOLERANCE &&
    Math.abs(a.y - b.y) <= INLINED_BOUNDS_TOLERANCE &&
    Math.abs(a.width - b.width) <= INLINED_BOUNDS_TOLERANCE &&
    Math.abs(a.height - b.height) <= INLINED_BOUNDS_TOLERANCE
  );
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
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
  /** Attached sheets seen via `sheet_focused`/`sheet_id`, kept across focus moves while the parent stays open and the sheet stays in place. */
  private readonly attached = new Map<string, { readonly parentId: string; readonly bounds?: Rect }>();
  private rank = 0;

  constructor(private readonly lock: ScreenLock) {}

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

  attachedIds(windows: readonly RawWindow[]): ReadonlySet<string> {
    const sheets = new Set(attachedSheetIds(windows));
    const byId = new Map<string, RawWindow>();
    for (const window of windows) byId.set(window.id, window);
    for (const window of windows) {
      if (!isReadable(window) || window.sheet_focused !== true || window.sheet_id === undefined || window.sheet_id === window.id) continue;
      const child = byId.get(window.sheet_id);
      if (child === undefined) continue;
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
      sheets.add(childId);
    }
    return sheets;
  }

  see(windows: readonly RawWindow[]): void {
    if (windows.every((window) => window.system === true)) {
      if ((this.first !== undefined || this.ranks.size > 0) && !this.lock.locked()) this.reset();
      return;
    }
    const sheets = this.attachedIds(windows);
    const topLevel = windows.filter((window) => !sheets.has(window.id));
    const open = new Set(topLevel.map((window) => window.id));
    for (const id of this.ranks.keys()) if (!open.has(id)) this.ranks.delete(id);
    const fresh = topLevel.filter((window) => !this.ranks.has(window.id)).toSorted((a, b) => Number(a.id) - Number(b.id) || 0);
    for (const window of fresh) this.ranks.set(window.id, (this.rank += 1));
    if (this.first !== undefined && !open.has(this.first)) {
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
    this.first ??= byPreference(windows, sheets).find(isReadable)?.id;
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

  inOrder(windows: readonly RawWindow[], exclude?: ReadonlySet<string>): RawWindow[] {
    const sheets = this.attachedIds(windows);
    const rank = (window: RawWindow): number => (window.id === this.first ? 0 : (this.ranks.get(window.id) ?? Number.MAX_SAFE_INTEGER));
    return windows.filter((window) => isReadable(window) && !sheets.has(window.id) && !exclude?.has(window.id)).toSorted((a, b) => rank(a) - rank(b));
  }
}
