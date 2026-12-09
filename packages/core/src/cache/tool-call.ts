/** Read-only project-tool calls in a recording: their input and output as plain JSON. */

import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '../internal/ids.ts';
import type { JsonValue } from '../types.ts';
import { MAX_TRACE_INPUT_CHARS } from './trace.ts';

/** Max serialized JSON size admitted for a recorded `callTool` input. */
const MAX_TRACE_TOOL_INPUT_BYTES = 16 * 1024;

/** Types what `JSON.parse` returned, which is always a JSON value. */
function isParsedJson(value: unknown): value is JsonValue {
  return value !== undefined;
}

/**
 * Whether JSON keeps `value` as it is: written and read back, it is
 * deep-equal to itself. A NaN, a `Date`, a `Map`, an array hole, `-0`, an
 * `undefined` property, or a cycle is not.
 */
function keptByJson(value: unknown): value is JsonValue {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return false;
  }
  return text !== undefined && isDeepStrictEqual(value, JSON.parse(text));
}

/**
 * `value` as JSON text reads it back, as the model request serializes a tool
 * result, or undefined when JSON cannot hold it: a function or a symbol, or
 * a bigint, a cycle, or a getter that throws, which make `stringify` throw.
 */
function jsonSnapshot(value: unknown): JsonValue | undefined {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (text === undefined) return undefined;
  const json: unknown = JSON.parse(text);
  return isParsedJson(json) ? json : undefined;
}

/**
 * Every string and number in `value`, and every object key when `keys` is
 * set; an array's items without their indexes. Each is read as it is, not as
 * JSON text, which escapes a newline, a quote, or a backslash and so hides a
 * secret that holds one.
 */
export function* jsonWords(value: JsonValue, { keys }: { readonly keys: boolean }): Generator<string | number> {
  const pending: JsonValue[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === 'string' || typeof next === 'number') {
      yield next;
    } else if (Array.isArray(next)) {
      for (const item of next) pending.push(item);
    } else if (next !== null && typeof next === 'object') {
      for (const [key, item] of Object.entries(next)) {
        if (keys) yield key;
        pending.push(item);
      }
    }
  }
}

/** Whether `redact` changes a key or a string or number anywhere in `value`: it holds a configured secret. */
export function holdsSecret(value: JsonValue, redact: (text: string) => string): boolean {
  for (const word of jsonWords(value, { keys: true })) {
    const text = String(word);
    if (redact(text) !== text) return true;
  }
  return false;
}

/**
 * Whether a recording admits `input`: JSON keeps it as it is (`keptByJson`),
 * its canonical text is within the byte cap, and each string within the
 * trace input cap. Replay hands `execute` the stored input, so a `Date`
 * stored as its string, or a dropped `undefined` property, would reach the
 * tool as a value the recorded call never had.
 */
function storableInput(input: unknown): input is JsonValue {
  if (!keptByJson(input) || Buffer.byteLength(canonicalJson(input), 'utf8') > MAX_TRACE_TOOL_INPUT_BYTES) return false;
  for (const word of jsonWords(input, { keys: false })) {
    if (typeof word === 'string' && word.length > MAX_TRACE_INPUT_CHARS) return false;
  }
  return true;
}

/** A tool's output as plain JSON (`jsonSnapshot`), or undefined when JSON cannot hold it or it holds a configured secret. */
export function plainToolOutput(value: unknown, redact: (text: string) => string): JsonValue | undefined {
  const json = jsonSnapshot(value === undefined ? null : value);
  return json === undefined || holdsSecret(json, redact) ? undefined : json;
}

/** A copy of a tool's input as stored, or undefined when a recording does not admit it (`storableInput`) or it holds a configured secret. */
export function sanitizeToolInput(value: unknown, redact: (text: string) => string): JsonValue | undefined {
  const input = value === undefined ? {} : value;
  return storableInput(input) && !holdsSecret(input, redact) ? structuredClone(input) : undefined;
}

/** A recorded `callTool` input, as read from disk, or undefined when it is not one (`storableInput`). */
export function readToolInputJson(document: unknown): JsonValue | undefined {
  return storableInput(document) ? document : undefined;
}
