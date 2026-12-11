/** What a screen shares of the app lifecycle, apart from the fixtures that build it. */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { AppScreenshotOptions, RecordingOptions, Screen, ScreenLifecycleMember } from '../types.ts';
import type { AppLifecycle } from './app.ts';

/** What a whole screen does over `lifecycle`: `screenshot` and recording, each a `screen.<member>` step. */
export function screenLifecycle(build: () => AppLifecycle): Pick<Screen, ScreenLifecycleMember> {
  // Built on the first call: a screen nothing captures or records on never reads the session's lifecycle inputs.
  const lifecycle = lazily(build);
  return {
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
