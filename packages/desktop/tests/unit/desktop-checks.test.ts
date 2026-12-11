import type { EngineCall, EngineStepFactory, EngineStepOptions } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { createDesktop } from '../../src/desktop.ts';
import type { DesktopSurface } from '../../src/surface.ts';

describe('app.open', () => {
  it('refuses unsupported launch options before it reads the app', async () => {
    const steps: EngineStepFactory = <Args extends unknown[], Result>(_options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) =>
      async (...args: Args): Promise<Result> => await run({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' }, ...args);
    const { appOpen } = createDesktop({ value: {} as DesktopSurface }, steps);
    await expect(appOpen!([])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(appOpen!({ restart: 42 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('app.open()') });
  });
});
