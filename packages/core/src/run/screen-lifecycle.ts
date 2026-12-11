/** What a screen and a context share of the app lifecycle, apart from the fixtures that build it. */

import { FIRST_SCREEN } from '../engine/contract.ts';
import { TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { stepTimeout } from '../internal/time.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { ActionOptions, AppScreenshotOptions, NavigateOptions, RecordedVideo, RecordingOptions, Screen, ScreenLifecycleMember } from '../types.ts';

/**
 * The app lifecycle of one session, over the screen `engine` names: each
 * call a step under the API name its caller gives, so the deprecated `app`
 * fixture, `screen`, and `context` share one implementation.
 */
export interface AppLifecycle {
  readonly baseUrl: string | undefined;
  /** Whether `open()` with no path opens something: the app URL, or a pinned app to launch. */
  opens(): boolean;
  /** `app.open()`: the base URL or `path` on a browser, a fresh launch of the pinned app on a device. */
  open(api: string, path: string | undefined): Promise<void>;
  /** Opens `url` as written; `timeout` replaces the lifecycle timeout. */
  navigate(api: string, url: string, timeout: number | undefined): Promise<void>;
  restart(api: string): Promise<void>;
  /** Clears persisted storage, recreates the app's execution, and reopens the base URL. */
  clear(api: string): Promise<void>;
  back(api: string, timeout: number | undefined): Promise<void>;
  screenshot(api: string, labelOrOptions?: string | AppScreenshotOptions, options?: AppScreenshotOptions): Promise<string>;
  startRecording(api: string, options?: RecordingOptions): Promise<void>;
  stopRecording(api: string): Promise<readonly [RecordedVideo, ...RecordedVideo[]]>;
  /** Reads the persisted storage as one opaque blob. */
  readStorage(api: string): Promise<Blob>;
  /** Replaces the persisted storage with a blob `readStorage` read. */
  writeStorage(api: string, storage: unknown): Promise<void>;
}

/**
 * What a whole screen does over `lifecycle`: `navigate`, `back`,
 * `screenshot`, and recording, each a `screen.<member>` step. `navigate` is
 * the engine's own when it has one (`EngineExtension.navigate`).
 */
export function screenLifecycle(build: () => AppLifecycle, navigate?: (url: string, options?: unknown) => Promise<void>): Pick<Screen, ScreenLifecycleMember> {
  // Built on the first call: a screen nothing navigates or records on never reads the session's lifecycle inputs.
  const lifecycle = lazily(build);
  // Async, so a refused argument rejects as every other failure of the call does.
  const coreNavigate = async (url: string, options?: NavigateOptions): Promise<void> => {
    if (typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', 'screen.navigate takes the URL to open, as a string');
    rejectUnknownOptions('screen.navigate', options, ['timeout']);
    stepTimeout(options?.timeout, 'screen.navigate');
    await lifecycle().navigate('screen.navigate', url, options?.timeout);
  };
  return {
    navigate: navigate ?? coreNavigate,
    back: async (options?: ActionOptions) => {
      rejectUnknownOptions('screen.back', options, ['timeout']);
      stepTimeout(options?.timeout, 'screen.back');
      await lifecycle().back('screen.back', options?.timeout);
    },
    screenshot: (labelOrOptions?: string | AppScreenshotOptions, options?: AppScreenshotOptions) => lifecycle().screenshot('screen.screenshot', labelOrOptions, options),
    startRecording: (options?: RecordingOptions) => lifecycle().startRecording('screen.startRecording', options),
    stopRecording: () => lifecycle().stopRecording('screen.stopRecording'),
  };
}

/** `engine` with every operation naming the first screen, where the engine addresses screens; else `engine` itself. */
export function pinnedEngine(engine: LocatorEngine): LocatorEngine {
  return engine.session.windows.addressable ? engine.onScreen(FIRST_SCREEN) : engine;
}

/** Builds a value on first read and keeps it. */
export function lazily<T>(build: () => T): () => T {
  let built: { value: T } | undefined;
  return () => (built ??= { value: build() }).value;
}
