/** A worker whose own claim fails after the pool took the device for it gives the device back. */

import { describe, expect, it, vi } from 'vitest';
import { EngineError } from '@e2e-dev/core/engine';
import { claimDevice, deviceOwner } from '../../src/session-lock.ts';
import { harness } from '../helpers/harness.ts';

vi.mock('../../src/session-lock.ts', async (original) => {
  const lock = await original<typeof import('../../src/session-lock.ts')>();
  return { ...lock, claimDevice: vi.fn(lock.claimDevice) };
});

describe('a surface claim that fails', () => {
  it('releases the claim the pool took for an unprepared worker', async () => {
    const real = vi.mocked(claimDevice).getMockImplementation()!;
    // The pool's acquire claims the device; the surface's own claim on it then throws, as a busy guard does.
    vi.mocked(claimDevice)
      .mockImplementationOnce(real)
      .mockImplementationOnce(() => {
        throw new EngineError('ENGINE_FAILURE', 'the device lock stayed busy', { retryable: false });
      });
    const h = harness({ device: 'iPhone 17' });
    await expect(h.start({ worker: null })).rejects.toMatchObject({ message: 'the device lock stayed busy' });
    expect(deviceOwner('iPhone 17')).toBeUndefined();
  });
});
