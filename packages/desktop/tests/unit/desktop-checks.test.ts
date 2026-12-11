import type { EngineCall, EngineStepFactory, EngineStepOptions } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { createDesktop } from '../../src/desktop.ts';
import type { DesktopSurface } from '../../src/surface.ts';

describe('desktop.waitForWindow', () => {
  it('refuses a trigger that is not a function before it reads the app', async () => {
    const steps: EngineStepFactory = <Args extends unknown[], Result>(_options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) =>
      async (...args: Args): Promise<Result> => await run({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' }, ...args);
    const { desktop } = createDesktop({ value: {} as DesktopSurface }, steps);
    await expect(desktop.waitForWindow(42 as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('desktop.waitForWindow()') });
  });
});
