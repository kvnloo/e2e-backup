import type { EngineCall, EngineStepFactory, EngineStepOptions } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { createDesktop } from '../../src/desktop.ts';
import type { DesktopSurface } from '../../src/surface.ts';

describe('desktop.waitForWindow', () => {
  it('refuses a trigger that is not a function in its check, before the step launches the app', async () => {
    const log: string[] = [];
    // As the harness runs a launching step: its check, then the launch, then the body.
    const steps: EngineStepFactory = <Args extends unknown[], Result>(options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) =>
      async (...args: Args): Promise<Result> => {
        options.check?.(...args);
        if (options.launches === true) log.push('launch');
        return await run({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' }, ...args);
      };
    const { desktop } = createDesktop({ value: {} as DesktopSurface }, steps);
    await expect(desktop.waitForWindow(42 as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('desktop.waitForWindow()') });
    expect(log).toEqual([]);
  });
});
