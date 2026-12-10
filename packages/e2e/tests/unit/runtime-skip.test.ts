import { describe, expect, it } from 'vitest';
import { isRuntimeSkip, lateRuntimeSkipError, runtimeSkipApi, runtimeSkipCause } from '../../src/internal/skip.ts';

describe('runtimeSkipCause', () => {
  it('reports explicit for a runtime skip from a copy of e2e that names no cause', () => {
    const older: unknown = { [Symbol.for('e2e.runtimeSkip.v1')]: true, reason: 'not here' };
    if (!isRuntimeSkip(older)) throw new Error('expected the brand to be recognized');
    expect(runtimeSkipCause(older)).toBe('explicit');
  });

  it('keeps fixme, and reads any other value as explicit', () => {
    expect(runtimeSkipCause({ reason: 'r', cause: 'fixme' })).toBe('fixme');
    expect(runtimeSkipCause({ reason: 'r', cause: 'explicit' })).toBe('explicit');
    expect(runtimeSkipCause({ reason: 'r', cause: 'skipped' })).toBe('explicit');
  });
});

describe('lateRuntimeSkipError', () => {
  it('names the API that skipped and says the verdict is already reached', () => {
    expect(lateRuntimeSkipError({ reason: 'r', api: 'test.skip' })).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'test.skip() cannot skip a test from an afterEach hook or a fixture teardown: its verdict is already reached',
    });
    expect(lateRuntimeSkipError({ reason: 'r', api: 'test.fixme' })).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'test.fixme() cannot mark a test from an afterEach hook or a fixture teardown: its verdict is already reached',
    });
  });

  it('reads a skip from a copy that names no API as test.skip', () => {
    expect(runtimeSkipApi({ reason: 'r' })).toBe('test.skip');
    expect(runtimeSkipApi({ reason: 'r', api: 'test.fixme' })).toBe('test.fixme');
    expect(runtimeSkipApi({ reason: 'r', api: 'test.skip' })).toBe('test.skip');
    expect(runtimeSkipApi({ reason: 'r', api: 'something else' })).toBe('test.skip');
  });
});
