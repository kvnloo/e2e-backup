import { describe, expect, it } from 'vitest';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { checkTargetApp, resolveTargetApp } from '@e2e-dev/core/lib/config/app';
import type { ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { PreparedEngines } from '@e2e-dev/core/lib/run/provision';
import { idleStart } from '../helpers/fake-engine.ts';

/** A target whose engine's `prepare` hands over `workers`, and records whether its `dispose` ran. */
function targetPreparing(workers: readonly unknown[], disposed: string[]): ResolvedTarget {
  const engine = defineEngine({
    name: 'fake',
    version: '1.0.0',
    spiVersion: 2,
    platform: 'fake',
    start: idleStart,
    prepare: async () => ({ workers, dispose: async () => void disposed.push('fake') }),
  });
  const app = resolveTargetApp('web', checkTargetApp('web', engine, { url: 'https://app.example.com' }), '/tmp/project');
  // The hook reads the target's name, engine, and app alone.
  return { name: 'web', engine, app } as unknown as ResolvedTarget;
}

/** Worker entries with a hole at index 1, which `forEach` never visits and JSON writes as `null`. */
function sparse(): unknown[] {
  const workers: unknown[] = [{ device: 'A' }];
  workers.length = 2;
  return workers;
}

const scope = { runId: 'run', projectRoot: '/tmp/project', signal: new AbortController().signal, headed: false, notice: () => undefined };

describe('PreparedEngines.prepare', () => {
  it('hands JSON worker entries over as they are', async () => {
    const engines = new PreparedEngines();
    const workers = [{ device: 'A', port: 4723, tags: ['fast'] }, null, 'B'];
    await expect(engines.prepare(targetPreparing(workers, []), 3, scope)).resolves.toEqual(workers);
  });

  it.each([
    ['a function', [{ connect: () => undefined }], 'prepare() worker entry 0 must be JSON-safe, found function'],
    ['a class instance', [{ url: new URL('https://grid.example.com') }], 'prepare() worker entry 0 must be JSON-safe'],
    ['a non-finite number', [{ port: 1 }, { port: Number.NaN }], 'prepare() worker entry 1 contains a non-finite number'],
    ['undefined in a list', [[undefined]], 'prepare() worker entry 0 must be JSON-safe, found undefined'],
    ['a hole', sparse(), 'prepare() worker entry 1 is missing'],
    ['an undefined entry', [{ device: 'A' }, undefined], 'prepare() worker entry 1 is missing'],
    ['a BigInt', [{ port: 4723n }], 'prepare() worker entry 0 must be JSON-safe, found bigint'],
    ['an infinite number', [Number.POSITIVE_INFINITY], 'prepare() worker entry 0 contains a non-finite number'],
    // Past the slots the run asked for, an entry is still checked: the array is validated as a whole.
    ['a bad entry past the slots', [{ device: 'A' }, { port: Number.NaN }], 'prepare() worker entry 1 contains a non-finite number', 1],
  ])('refuses %s as a non-retryable engine failure, and still disposes what it prepared', async (_name, workers, message, slots?: number) => {
    const disposed: string[] = [];
    const engines = new PreparedEngines();
    await expect(engines.prepare(targetPreparing(workers, disposed), slots ?? workers.length, scope)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: expect.stringContaining(message),
    });
    await engines.dispose({ timeoutMs: 1000, onFailure: (cause) => { throw cause; } });
    expect(disposed).toEqual(['fake']);
  });
});
