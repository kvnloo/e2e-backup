import { EngineError, FIRST_SCREEN, TestError, type SemanticNode } from '@e2e-dev/core/engine';
import type { RawWindow } from './driver.ts';
import type { ProjectedScreen, Rect } from './nodes.ts';

export function byPreference(windows: readonly RawWindow[]): RawWindow[] {
  const sheets = attachedSheetIds(windows);
  const rank = (window: RawWindow): number => {
    if (window.is_focused === true) return 0;
    if (window.is_main === true) return 1;
    return window.visible !== false ? 2 : 3;
  };
  return windows.filter((window) => window.system !== true && !sheets.has(window.id)).toSorted((a, b) => rank(a) - rank(b));
}

function isReadable(window: RawWindow): boolean {
  return window.system !== true && window.accessible !== false;
}

function attachedSheetIds(windows: readonly RawWindow[]): ReadonlySet<string> {
  const sheets = new Set<string>();
  for (const window of windows) {
    if (isReadable(window) && window.sheet_focused === true && window.sheet_id !== undefined && window.sheet_id !== window.id) {
      sheets.add(window.sheet_id);
    }
  }
  return sheets;
}

const INLINED_DIALOG_ROLES = new Set(['dialog', 'alertdialog']);

const INLINED_BOUNDS_TOLERANCE = 4;

export function inlinedInScreen(window: RawWindow, screen: ProjectedScreen): boolean {
  if (window.id === screen.windowId) return false;
  if (screen.sheet !== undefined && screen.sheet !== UNKNOWN_SHEET && window.id === screen.sheet) return true;
  const dialogs = collectDialogs(screen.root);
  if (dialogs.length === 0) return false;
  const candidateBounds = window.bounds;
  const hasCandidateBounds = candidateBounds !== undefined && candidateBounds.width > 0 && candidateBounds.height > 0;
  if (hasCandidateBounds) {
    for (const dialog of dialogs) {
      if (dialog.rect === undefined || dialog.rect.width <= 0 || dialog.rect.height <= 0) continue;
      const dialogBounds: Rect = {
        x: screen.window.x + dialog.rect.x,
        y: screen.window.y + dialog.rect.y,
        width: dialog.rect.width,
        height: dialog.rect.height,
      };
      if (nearlySameRect(dialogBounds, candidateBounds)) return true;
    }
  }
  const title = window.title?.trim();
  if (screen.sheet !== undefined && title !== undefined && title !== '') {
    const overlapsParent = !hasCandidateBounds || screen.window.width <= 0 || screen.window.height <= 0 || rectsOverlap(candidateBounds, screen.window);
    if (overlapsParent && dialogs.some((dialog) => dialog.name?.trim() === title)) return true;
  }
  return false;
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
  private rank = 0;

  constructor(private readonly lock: ScreenLock) {}

  reset(): void {
    this.first = undefined;
    this.missingFirst = undefined;
    this.ranks.clear();
  }

  launched(id: string): void {
    this.first = id;
    this.missingFirst = undefined;
  }

  see(windows: readonly RawWindow[]): void {
    if (windows.every((window) => window.system === true)) {
      if ((this.first !== undefined || this.ranks.size > 0) && !this.lock.locked()) this.reset();
      return;
    }
    const sheets = attachedSheetIds(windows);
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
    this.first ??= byPreference(windows).find(isReadable)?.id;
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
    const sheets = attachedSheetIds(windows);
    const rank = (window: RawWindow): number => (window.id === this.first ? 0 : (this.ranks.get(window.id) ?? Number.MAX_SAFE_INTEGER));
    return windows.filter((window) => isReadable(window) && !sheets.has(window.id) && !exclude?.has(window.id)).toSorted((a, b) => rank(a) - rank(b));
  }
}
