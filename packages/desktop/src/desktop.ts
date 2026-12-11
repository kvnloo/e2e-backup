import { rejectUnknownOptions, TestError, type AppOpenOptions, type EngineStepFactory, type RevocableHandle } from '@e2e-dev/core/engine';
import type { DesktopExtension, DesktopMetadata } from './fixtures.ts';
import type { DesktopSurface } from './surface.ts';

/** Read through the revocable handle so a closed context cannot reach the next app. */
export function createDesktop(
  held: Pick<RevocableHandle<DesktopSurface>, 'value'>,
  step: EngineStepFactory,
): DesktopExtension {
  const metadata: DesktopMetadata = {
    get driverVersion() {
      return held.value.driverVersion;
    },
  };
  const appOpen = step(
    { name: 'app.open', label: (options?: unknown) => (restarts(options) ? '{ restart: true }' : ''), opens: true, timeout: (options?: unknown) => timeoutOf(options) ?? 'lifecycle' },
    async (call, options?: unknown) => {
      if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) throw new TestError('INVALID_ARGUMENT', 'app.open() takes { restart, timeout }');
      rejectUnknownOptions('app.open', options, ['restart', 'timeout']);
      const { restart } = (options ?? {}) as AppOpenOptions;
      if (restart !== undefined && typeof restart !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'app.open() option restart must be a boolean');
      await (restart === true ? held.value.restart(call) : held.value.launch(call));
    },
  );
  return { appOpen, metadata };
}

/** Whether `app.open()` was asked to relaunch a running app: its step label. */
function restarts(options: unknown): boolean {
  return typeof options === 'object' && options !== null && (options as { readonly restart?: unknown }).restart === true;
}

/** A call's own `timeout`, read off options of any shape: the step checks it as a budget. */
function timeoutOf(options: unknown): number | undefined {
  return typeof options === 'object' && options !== null ? ((options as { readonly timeout?: unknown }).timeout as number | undefined) : undefined;
}
