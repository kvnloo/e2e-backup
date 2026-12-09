/**
 * The surface's single operation entry, exercised without a browser: latched
 * errors fail the next step once, and cancellation is honoured before and
 * during a call.
 */

import { describe, expect, it } from 'vitest';
import { TestError, type EngineCall, type EngineOpenOptions } from '@e2e-dev/core/engine';
import { PlaywrightSurface } from '../../src/surface.ts';
import { webSettings, type WebWorker } from '../../src/worker.ts';
import { appAt, call } from '../helpers/harness.ts';

function operation(signal = new AbortController().signal): EngineCall {
  return call({ signal, timeoutMs: 1_000 });
}

/** A handle with no session behind it: what `guard` runs before a browser context exists. */
function unopened(): PlaywrightSurface {
  const worker = { settings: webSettings({}, undefined), app: appAt(undefined), configuredInitScripts: () => [] };
  const construct = PlaywrightSurface as unknown as new (worker: WebWorker, options: EngineOpenOptions, dir: string) => PlaywrightSurface;
  return new construct(worker as unknown as WebWorker, { signal: new AbortController().signal }, '/nonexistent');
}

describe('PlaywrightSurface.guard', () => {
  it('rethrows a latched error once, with its own classification, before running anything', async () => {
    const surface = unopened();
    const violation = new TestError('ACTION_FAILED', 'route handler returned without deciding');
    surface.latch.latch(violation);
    let ran = 0;
    const step = () =>
      surface.guard(operation(), 'step', async () => {
        ran += 1;
        return 'ok';
      });
    await expect(step()).rejects.toBe(violation);
    expect(ran).toBe(0);
    await expect(step()).resolves.toBe('ok');
  });

  it('fails an operation with the error a handler latched while it ran, which caused it', async () => {
    const surface = unopened();
    const refused = new TestError('INVALID_ARGUMENT', 'route.fulfill has an invalid header name: "bad name"');
    const step = surface.guard(operation(), 'navigation', async () => {
      surface.latch.latch(refused);
      throw new Error('page.goto: net::ERR_FAILED');
    });
    await expect(step).rejects.toBe(refused);
    await expect(surface.guard(operation(), 'step', async () => 'ok')).resolves.toBe('ok');
  });

  it('refuses an already-cancelled operation as CANCELLED', async () => {
    const surface = unopened();
    const controller = new AbortController();
    controller.abort();
    await expect(surface.guard(operation(controller.signal), 'step', async () => 1)).rejects.toMatchObject({
      code: 'CANCELLED',
      retryable: false,
    });
  });

  it('stops waiting on a call once the operation aborts mid-flight', async () => {
    const surface = unopened();
    const controller = new AbortController();
    const pending = surface.guard(
      operation(controller.signal),
      'step',
      () => new Promise<never>(() => undefined),
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
