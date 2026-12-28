import { types } from 'node:util';
import {
  EngineError,
  pollCondition,
  rejectUnknownOptions,
  TestError,
  timeoutOption,
  type Deadline,
  type EngineStepFactory,
} from '@e2e-dev/core/engine';
import { DriverFailure, translate, type RawMenuItem, type RawMenuLevelItem } from './driver.ts';
import type { DesktopMenu, DesktopMenuItem } from './fixtures.ts';
import { toCombo } from './keys.ts';
import type { DesktopSurface } from './surface.ts';

function pressable(shortcut: string): boolean {
  try {
    toCombo(shortcut, 'macos');
    return true;
  } catch {
    return false;
  }
}

export function menuItems(raw: readonly RawMenuItem[]): DesktopMenuItem[] {
  return raw.map((item) => ({
    label: item.title,
    enabled: item.enabled,
    checked: item.checked,
    ...(item.shortcut === undefined || !pressable(item.shortcut) ? {} : { shortcut: item.shortcut }),
    ...(item.submenu === undefined ? {} : { submenu: menuItems(item.submenu) }),
  }));
}

type MenuMatch =
  | { readonly kind: 'item'; readonly labels: string[]; readonly titles: string[][] }
  | { readonly kind: 'none'; readonly reason: string }
  | { readonly kind: 'ambiguous'; readonly reason: string };

function matches(label: string, pattern: string | RegExp): boolean {
  if (typeof pattern === 'string') return label === pattern;
  return new RegExp(pattern).test(label);
}

function quoted(path: readonly string[]): string {
  return path.map((label) => JSON.stringify(label)).join(' > ');
}

async function matchMenuPath(
  readLevel: (labels: readonly string[]) => Promise<readonly RawMenuLevelItem[]>,
  path: readonly (string | RegExp)[],
): Promise<MenuMatch> {
  const labels: string[] = [];
  const titles: string[][] = [];
  for (const [index, pattern] of path.entries()) {
    const level = await readLevel([...labels]);
    titles.push(level.map((item) => item.title));
    const found = level.filter((item) => matches(item.title, pattern));
    const shown = quoted([...labels, String(pattern)]);
    if (found.length > 1) {
      return {
        kind: 'ambiguous',
        reason: `${shown} matches ${found.length} items (${found.map((item) => JSON.stringify(item.title)).join(', ')}): name one exactly`,
      };
    }
    const [item] = found;
    if (item === undefined) return { kind: 'none', reason: `the menu has no item ${shown}` };
    labels.push(item.title);
    const last = index === path.length - 1;
    if (!last && !item.hasSubmenu) return { kind: 'none', reason: `${quoted(labels)} opens no submenu` };
    if (last && item.hasSubmenu) return { kind: 'none', reason: `${quoted(labels)} opens a submenu: name an item in it` };
    if (last && !item.enabled) return { kind: 'none', reason: `${quoted(labels)} is disabled` };
  }
  return { kind: 'item', labels, titles };
}

export interface MenuClickRequest {
  readonly deadline: Deadline;
  readonly signal: AbortSignal;
  readonly path: readonly (string | RegExp)[];
  readonly readLevel: (labels: readonly string[]) => Promise<readonly RawMenuLevelItem[]>;
  readonly click: (labels: string[], titles: string[][]) => Promise<void>;
}

export async function pressMenuPath({ deadline, signal, path, readLevel, click }: MenuClickRequest): Promise<void> {
  let reason = 'the menu bar was not read in time';
  await pollCondition({
    deadline,
    signal,
    negated: false,
    evaluate: async () => {
      let match: MenuMatch;
      try {
        match = await matchMenuPath(readLevel, path);
      } catch (cause) {
        if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE') {
          reason = cause.message;
          return false;
        }
        if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') return false;
        throw cause;
      }
      if (match.kind === 'ambiguous') throw new TestError('INVALID_ARGUMENT', `app.menu.click: ${match.reason}`);
      if (match.kind === 'none') {
        reason = match.reason;
        return false;
      }
      try {
        await click(match.labels, match.titles);
      } catch (cause) {
        if (!(cause instanceof EngineError) || cause.code !== 'NOT_ACTIONABLE') throw cause;
        reason = cause.message;
        return false;
      }
      return true;
    },
    onTimeout: (cause) =>
      cause instanceof Error && !(cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT')
        ? cause
        : new EngineError('NOT_ACTIONABLE', reason.startsWith('app.menu.click: ') ? reason : `app.menu.click: ${reason}`, {
            retryable: false,
          }),
  });
}

function isMissingOrBusyMenuFailure(cause: DriverFailure): boolean {
  if (cause.code === 'STALE_REF' || cause.code === 'ELEMENT_NOT_FOUND') return true;
  return cause.code === 'APP_UNRESPONSIVE' && cause.details.retryable === true;
}

export function translateMenuError(cause: unknown, label: string, input: boolean): Error {
  const undelivered = cause instanceof DriverFailure && (!input || cause.notDelivered);
  if (undelivered && isMissingOrBusyMenuFailure(cause)) {
    const text = cause.message.startsWith(`${label}: `) ? cause.message : `${label}: ${cause.message}`;
    return new EngineError('NOT_ACTIONABLE', text, { retryable: false, cause });
  }
  return translate(cause, label, input);
}

function isPattern(value: unknown): value is string | RegExp {
  return typeof value === 'string' || types.isRegExp(value);
}

export function desktopMenu(surface: () => DesktopSurface, step: EngineStepFactory): DesktopMenu {
  return {
    items: step({ name: 'app.menu.items' }, (call) => surface().menuItems(call)),
    click: step(
      {
        name: 'app.menu.click',
        label: (path: readonly (string | RegExp)[]) => {
          if (!Array.isArray(path) || path.length === 0) return '';
          const segments = Array.from(path);
          return segments.every(isPattern) ? segments.map(String).join(' > ') : '';
        },
        timeout: (_path, options?: { readonly timeout?: number }) => timeoutOption(options),
      },
      async (call, path: readonly (string | RegExp)[], options?: { readonly timeout?: number }) => {
        rejectUnknownOptions('app.menu.click', options, ['timeout']);
        const segments = Array.isArray(path) ? Array.from(path) : undefined;
        if (segments === undefined || segments.length === 0 || !segments.every(isPattern)) {
          throw new TestError(
            'INVALID_ARGUMENT',
            `app.menu.click() takes the item's path from the menu bar down, a string or a RegExp per level: ['File', 'Save']`,
          );
        }
        await surface().clickMenu(segments, call);
      },
    ),
  };
}
