/**
 * What an engine returns, held to the contract at the seam: a wrong shape
 * fails where the engine produced it, not as a missing member later.
 */

import { EngineError } from './contract.ts';
import type { EngineExtension, EngineStorageData } from './index.ts';
import type { ViewportIntersection } from './surface.ts';

/**
 * What `storage.get` returned, held to `EngineStorageData` at the seam: bytes,
 * and an ISO-8601 `expiresAt` when there is one. The message never quotes
 * the value, which is a credential.
 */
export function checkStorage(value: EngineStorageData, engineName: string): EngineStorageData {
  const invalid = (what: string): never => {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName}: storage.get() ${what}`, { retryable: false });
  };
  if (typeof value !== 'object' || value === null) return invalid('must return { data, expiresAt? }');
  const { data, expiresAt } = value as Partial<Record<keyof EngineStorageData, unknown>>;
  if (!(data instanceof Uint8Array)) invalid(`returned data of type ${typeof data}, not a Uint8Array`);
  if (expiresAt !== undefined && (typeof expiresAt !== 'string' || !ISO_TIME.test(expiresAt) || Number.isNaN(Date.parse(expiresAt)))) {
    invalid('returned an expiresAt that is not an ISO-8601 time');
  }
  return value;
}

/** An ISO-8601 date and time with a zone, as `Date.prototype.toISOString` and most engines write it. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** An `extend` result held to its shape, so a wrong one fails where the engine built it, not as a missing member later. */
export function checkExtension(value: unknown, engineName: string): EngineExtension {
  const invalid = (what: string): never => {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName}: extend() ${what}`, { retryable: false });
  };
  if (typeof value !== 'object' || value === null) return invalid('must return an object of { context, screen, agentTools }');
  const { context, screen, agentTools } = value as Partial<Record<keyof EngineExtension, unknown>>;
  if (context !== undefined && !isPlainObject(context)) invalid('context must be a plain object of members');
  if (screen !== undefined && typeof screen !== 'function') invalid('screen must be a function that returns the members of one screen');
  if (agentTools !== undefined && !isPlainObject(agentTools)) invalid('agentTools must be an object of defineTool values by name');
  return value as EngineExtension;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * An engine's `measureViewportIntersection` answer, held to the contract: a
 * matcher must never pass on a ratio outside 0 to 1, a missing verdict, or a
 * ratio that contradicts the verdict (`{ intersects: false, ratio: 1 }`).
 */
export function checkIntersection(value: ViewportIntersection, engineName: string): ViewportIntersection {
  const { intersects, ratio } = (value ?? {}) as Partial<Record<keyof ViewportIntersection, unknown>>;
  const validRatio =
    ratio === undefined || (typeof ratio === 'number' && ratio >= 0 && ratio <= 1 && ratio > 0 === intersects);
  if (typeof intersects !== 'boolean' || !validRatio) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `engine ${engineName} returned an invalid viewport intersection: intersects must be a boolean, and ratio a number from 0 to 1 that is above 0 exactly when intersects is true`,
      { retryable: false },
    );
  }
  return ratio === undefined ? { intersects } : { intersects, ratio };
}
