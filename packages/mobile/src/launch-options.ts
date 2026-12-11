/** The options `app.open()` and `screen.navigate()` take on a device, checked before anything reaches it. */

import { obj, rejectUnknownOptions, TestError } from '@e2e-dev/core/engine';
import type { MobileAppOpenOptions, MobileNavigateOptions } from './fixtures.ts';
import type { OpenPinnedAppOptions } from './surface.ts';

/** A call's own `timeout`, read off options of any shape: the step checks it as a budget. */
export function timeoutOf(options: unknown): number | undefined {
  if (typeof options !== 'object' || options === null) return undefined;
  const { timeout } = options as { readonly timeout?: unknown };
  return timeout as number | undefined;
}

/** Whether `app.open()` was asked to relaunch a running app: its step label. */
export function restarts(options: unknown): boolean {
  return typeof options === 'object' && options !== null && (options as { readonly restart?: unknown }).restart === true;
}

/** `app.open()`'s options without its timeout, which the step spends. */
export function openOptions(given: unknown): OpenPinnedAppOptions {
  if (given !== undefined && (typeof given !== 'object' || given === null)) throw new TestError('INVALID_ARGUMENT', 'app.open() takes { restart, timeout, launchArguments, permissions }');
  const options = given as MobileAppOpenOptions | undefined;
  rejectUnknownOptions('app.open', options, ['timeout', 'restart', 'launchArguments', 'permissions']);
  if (options?.restart !== undefined && typeof options.restart !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'app.open() option restart must be a boolean');
  return obj({ restart: options?.restart, launchArguments: options?.launchArguments, permissions: options?.permissions });
}

/** `screen.navigate()`'s options without its timeout, which the step spends. */
export function navigateOptions(options: MobileNavigateOptions | undefined): { readonly app?: string } {
  rejectUnknownOptions('screen.navigate', options, ['timeout', 'app']);
  if (options?.app !== undefined && (typeof options.app !== 'string' || options.app.trim() === '')) {
    throw new TestError('INVALID_ARGUMENT', 'screen.navigate(url, { app }) takes a bundle id, package, or display name');
  }
  return obj({ app: options?.app });
}
