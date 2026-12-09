/**
 * The desktop engine for e2e: a desktop body built with the public
 * `defineEngine`, validated by the same rules and graded by the same
 * capabilities as any other engine. Core imports nothing from here; this
 * package imports the contract from `@e2e-dev/core/engine` and adds
 * `context.desktop` the way the browser engine adds `context.browser`.
 */

import { createRequire } from 'node:module';
import { defineEngine, EngineError, type EngineDisposeOptions, type EngineHandle, type LocatorActionKind, type PointerActionKind } from '@e2e-dev/core/engine';
import { validateDesktopApp } from './app.ts';
import { createDesktop } from './desktop.ts';
import { loadNativeDriver, type DesktopDriver } from './driver.ts';
import type { DesktopContextMembers } from './fixtures.ts';
import { hostPlatform, requireSupportedOS, resolveOptions, unsupportedPlatform, type DesktopOptions, type DesktopPlatform, type ResolvedDesktopOptions } from './options.ts';
import { DesktopSurface } from './surface.ts';

/**
 * What `perform` honors without physical input: the accessibility API (UI
 * Automation on Windows), and keys sent into the app's own event queue (its
 * window's message queue on Windows), which reach its key window while it
 * stays in the background. On Windows a key combo with a modifier (other than
 * Shift with a letter) needs the real keyboard, so the driver refuses it
 * without physical input.
 */
const ACTIONS: readonly LocatorActionKind[] = ['tap', 'secondaryTap', 'fill', 'clear', 'check', 'uncheck', 'focus', 'scrollIntoView', 'selectOption', 'swipe', 'press'];

/** What physical input adds: a double click and the pointer over a control, which need the real pointer, and taps at a point. */
const PHYSICAL_ACTIONS: readonly LocatorActionKind[] = [...ACTIONS, 'doubleTap', 'hover'];
const PHYSICAL_POINTER_ACTIONS: readonly PointerActionKind[] = ['tap', 'doubleTap', 'secondaryTap', 'hover'];

/** What `prepare` hands the one worker: nothing, since it drives this machine's own screen. */
export type DesktopWorkerData = Readonly<Record<string, never>>;

/** One context open on a desktop worker. Its operations fail with `INVALID_STATE` once it is disposed. */
export class DesktopHandle {
  private opened: DesktopSurface | undefined;

  constructor(surface: DesktopSurface) {
    this.opened = surface;
  }

  /** The worker's surface, while this handle is open. */
  get surface(): DesktopSurface {
    if (this.opened === undefined) throw new EngineError('INVALID_STATE', 'the desktop context is closed', { retryable: false });
    return this.opened;
  }

  /** Quits the app the context launched and frees the worker for the next one. */
  async dispose({ signal }: EngineDisposeOptions): Promise<void> {
    const surface = this.opened;
    this.opened = undefined;
    await surface?.close(signal);
  }
}

/**
 * The handle `desktop()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface DesktopEngine<Platform extends string = string> extends EngineHandle<DesktopHandle, DesktopWorkerData, Platform, DesktopContextMembers> {}

/**
 * Creates one desktop engine: it drives the target's app on this machine,
 * a macOS or a Windows one, one worker and one context at a time. Its
 * platform label is the OS the config loads on (`macos` or `windows`), so a
 * test's `platforms` picks the OS it runs on. A test launches the app with
 * `app.open()`; every context ends with the app quit. A config that names it
 * loads on any OS, and its other targets run elsewhere when `--target` picks
 * them; a run that includes this target stops before any test starts on any
 * other OS.
 */
export function desktop(options: DesktopOptions = {}): DesktopEngine<DesktopPlatform> {
  // Off macOS and Windows the label is never used: the run stops in `prepare`.
  return defineDesktop(resolveOptions(options), hostPlatform() ?? 'macos', loadNativeDriver, true);
}

/** `desktop()` over options already resolved and a given driver loader; tests pass a scripted one. */
export function defineDesktop(
  resolved: ResolvedDesktopOptions,
  platform: DesktopPlatform,
  loadDriver: () => DesktopDriver,
  checkHost = false,
): DesktopEngine<DesktopPlatform> {
  const physical = resolved.physicalInput;
  return defineEngine<DesktopHandle, DesktopWorkerData, DesktopPlatform, DesktopContextMembers>({
    name: 'desktop',
    version: ownVersion(),
    spiVersion: 2,
    platform,
    validate: (app, validateOptions) => validateDesktopApp(app, validateOptions, platform),
    doctor: async (doctorOptions) =>
      checkHost && hostPlatform() === undefined
        ? [{ id: 'platform', status: 'fail' as const, message: unsupportedPlatform() }]
        : await new DesktopSurface(resolved, platform, loadDriver).doctor(doctorOptions),
    prepare: async () => {
      if (checkHost) requireSupportedOS();
      // Loaded once in the runner, so a machine without the driver fails before any test starts.
      loadDriver();
      // One worker per target: two would share one screen and one app.
      return { workers: [{}] };
    },
    start: async (startOptions) => {
      if (checkHost) requireSupportedOS();
      const surface = new DesktopSurface(resolved, platform, loadDriver);
      try {
        await surface.start({ ...startOptions, env: process.env });
      } catch (cause) {
        // No worker reaches core to dispose: the private state directory goes here.
        await surface.dispose(startOptions.signal).catch(() => undefined);
        throw cause;
      }
      return {
        open: async (openOptions) => {
          surface.open(openOptions);
          return new DesktopHandle(surface);
        },
        dispose: ({ signal }) => surface.dispose(signal),
      };
    },
    observe: (handle, observeOptions, call) => handle.surface.observe(call, observeOptions),
    locate: (handle, expression, call) => handle.surface.locate(expression, call),
    perform: (handle, ref, action, call) => handle.surface.perform(ref, action, call),
    actions: { kinds: physical ? PHYSICAL_ACTIONS : ACTIONS },
    ...(physical
      ? { performAt: (handle: DesktopHandle, point, action, call) => handle.surface.performAt(point, action, call), pointerActions: { kinds: PHYSICAL_POINTER_ACTIONS } }
      : {}),
    info: async (handle) => handle.surface.info(),
    // No `navigate`: a desktop app has no URL, so the runner serves `app.open()`
    // with `restart`, a fresh launch of the target's app.
    restart: (handle, call) => handle.surface.restart(call),
    // Keystrokes into whatever has focus: into the app's event queue, or with `physicalInput` through the real keyboard.
    keyboard: {
      type: (handle, { text, replace }, call) => handle.surface.typeText(text, { replace: replace === true }, call),
      press: (handle, { key, modifiers }, call) => handle.surface.pressKey([...(modifiers ?? []), key].join('+'), call),
    },
    artifacts: {
      screenshot: (handle, screenshotOptions, call) => handle.surface.screenshot(screenshotOptions, call),
    },
    // No `open`: only the app opens a window.
    screens: {
      list: (handle, call) => handle.surface.screens(call),
      focus: (handle, { id }, call) => handle.surface.activateScreen(id, call),
      close: (handle, { id }, call) => handle.surface.closeScreen(id, call),
    },
    extend: (handle, step) => ({ context: { desktop: createDesktop(handle, step) } }),
  });
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
