import { describe, expect, it } from 'vitest';
import type { EngineStorageData } from '@e2e-dev/core/lib/engine/index';
import { checkStorage } from '@e2e-dev/core/lib/engine/results';

const data = new TextEncoder().encode('{"cookies":[{"name":"sid","value":"cookie-value"}]}');

describe('storage.get() at the seam', () => {
  it('passes bytes with or without an ISO-8601 expiresAt', () => {
    const plain = { data };
    expect(checkStorage(plain, 'fake')).toBe(plain);
    const expiring = { data, expiresAt: '2099-01-01T00:00:00.000Z' };
    expect(checkStorage(expiring, 'fake')).toBe(expiring);
    expect(checkStorage({ data, expiresAt: '2099-01-01T00:00:00+02:00' }, 'fake').expiresAt).toBe('2099-01-01T00:00:00+02:00');
  });

  it.each([
    ['nothing', undefined, 'storage.get() must return { data, expiresAt? }'],
    ['a string for data', { data: 'cookie-value' }, 'storage.get() returned data of type string, not a Uint8Array'],
    ['a plain array for data', { data: [...data] }, 'storage.get() returned data of type object, not a Uint8Array'],
    ['a date that is not ISO-8601', { data, expiresAt: 'tomorrow' }, 'storage.get() returned an expiresAt that is not an ISO-8601 time'],
    ['a number for expiresAt', { data, expiresAt: 4102444800000 }, 'storage.get() returned an expiresAt that is not an ISO-8601 time'],
    ['an impossible date', { data, expiresAt: '2099-13-45T00:00:00Z' }, 'storage.get() returned an expiresAt that is not an ISO-8601 time'],
  ])('refuses %s as a non-retryable engine failure that quotes no value', (_name, value, message) => {
    let error: unknown;
    try {
      checkStorage(value as unknown as EngineStorageData, 'fake');
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toMatchObject({ code: 'ENGINE_FAILURE', retryable: false, message: `engine fake: ${message}` });
    expect((error as Error).message).not.toContain('cookie-value');
  });
});
