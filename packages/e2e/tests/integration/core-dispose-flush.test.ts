/** Disposing of a context cuts its running calls before it waits on the agent cache, whose store may stall. */
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { launch } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';

// Non-literal, as engine-runtime.ts loads the engine module: a literal import shares Vite's inlined copy with the unit project, a WeakMap `launch` never wrote to.
const internalsModule = '@e2e-dev/core/lib/core/internals';
const { contextInternals } = (await import(internalsModule)) as typeof import('@e2e-dev/core/lib/core/internals');

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('dispose() with a stalled cache flush', { timeout: 60_000 }, () => {
  it('cancels the running calls before it waits on the flush', async () => {
    const fake = createFakeEngine({ onNavigate: (url) => (url.endsWith('/slow') ? new Promise(() => undefined) : undefined) });
    mkdirSync(PROJECTS, { recursive: true });
    const context = await launch(fake.engine, { cwd: mkdtempSync(path.join(PROJECTS, 'dispose-flush-')), app: FAKE_APP });
    let release = (): void => undefined;
    let flushing = false;
    // Stands in for a remote cache store that does not answer.
    contextInternals(context).closers.push(() => {
      flushing = true;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const running = context.screen.navigate('/slow').then(() => undefined, (cause: unknown) => cause);
    let settled = false;
    const disposed = context.dispose().finally(() => {
      settled = true;
    });
    const timer = new Promise((resolve) => setTimeout(() => resolve('still running'), 5_000).unref());
    // A flush that ran first would leave the navigation running until the store answered.
    expect(await Promise.race([running, timer])).toMatchObject({ code: 'CANCELLED', message: expect.stringContaining('screen.navigate') });
    await expect.poll(() => flushing).toBe(true);
    expect(settled).toBe(false);
    release();
    await disposed;
  });
});
