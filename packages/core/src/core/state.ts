/**
 * `SessionState`: what an `@e2e-dev/core` session's `saveState()` captures (the
 * engine's cookies, storage, or app data), held in memory. It leaves the
 * process only encrypted, under a key the caller holds, as a `session-state-2`
 * document; there is no plaintext export.
 */

import type { EngineStorageData } from '../engine/index.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { isRecord } from '../internal/objects.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { timestamp } from '../internal/ids.ts';
import type { RestoredState } from '../run/engine-sessions.ts';
import type { SavedSecrets } from '../run/secrecy.ts';
import { openSessionPayload, payloadData, sealSessionPayload, type SealedState } from '../run/sessions.ts';

/** What a state is bound to: it restores only on a host of the same engine, platform, and app. */
export interface StateIdentity {
  readonly engine: string;
  readonly platform: string;
  readonly appIdentity: string;
  /** The app as a message names it: its URL, bundle id, or declared identity. Absent on an imported state, whose document holds the digest alone. */
  readonly app?: string;
}

/** The `session-state-2` wire format, pinned by `schema/session-state-v2.schema.json`. */
interface StateDocument {
  schemaVersion: 'session-state-2';
  engine: string;
  platform: string;
  appIdentity: string;
  createdAt: string;
  expiresAt?: string;
  /** Authenticated, never encrypted: which secrets the payload carries values for. */
  secrecy: { names: string[] };
  state: SealedState;
}

const KEY_BYTES = 32;
const KEY_OPTION_KEYS = ['key'] as const;

/** The options of `export` and `import`: the AES-256-GCM key, 32 bytes the caller keeps. */
export interface SessionStateKeyOptions {
  readonly key: Uint8Array;
}

const held = new WeakMap<SessionState, { readonly identity: StateIdentity; readonly saved: RestoredState }>();

/**
 * A captured session state. Pass it to `host.newSession({ state })` to start
 * a session from it, on a host of the same engine, platform, and app.
 */
export class SessionState {
  /** The engine that captured it, by name. */
  readonly engine: string;
  /** The platform it was captured on. */
  readonly platform: string;

  private constructor(identity: StateIdentity, saved: RestoredState) {
    this.engine = identity.engine;
    this.platform = identity.platform;
    held.set(this, { identity, saved });
    Object.freeze(this);
  }

  /**
   * Encrypts the state with `key` (AES-256-GCM, 32 bytes) into a
   * `session-state-2` document, as UTF-8 bytes. The document names the
   * engine, the platform, a digest of the app, and the names of the secrets
   * in the clear, authenticated; everything the state holds, secret values
   * included, is in the ciphertext.
   */
  // oxlint-disable-next-line typescript/require-await -- async so a bad key rejects instead of throwing
  async export(options: SessionStateKeyOptions): Promise<Uint8Array> {
    rejectUnknownOptions('SessionState.export', options, KEY_OPTION_KEYS);
    const key = requireKey(options, 'SessionState.export');
    const { identity, saved } = held.get(this)!;
    const document: StateDocument = sealSessionPayload(
      {
        schemaVersion: 'session-state-2' as const,
        engine: identity.engine,
        platform: identity.platform,
        appIdentity: identity.appIdentity,
        createdAt: timestamp(),
        ...(saved.state.expiresAt === undefined ? {} : { expiresAt: timestamp(new Date(saved.state.expiresAt)) }),
      },
      saved.state.data,
      saved.secrets,
      key,
    );
    // Written only when `import` reads it back: the schema caps the ciphertext, the state and its base64 inside it.
    if (document.state.ciphertext.length > CIPHERTEXT_MAX_CHARS) {
      throw new ConfigurationError(
        'SESSION_INVALID',
        `the session state is ${mebibytes(document.state.ciphertext.length * 0.75)} MiB encrypted, past the ${mebibytes(CIPHERTEXT_MAX_CHARS * 0.75)} MiB a session-state-2 document holds; save less state, such as fewer or smaller cookies and storage entries`,
      );
    }
    return new TextEncoder().encode(`${JSON.stringify(document)}\n`);
  }

  /**
   * Decrypts a document `export` wrote. A document that is not
   * `session-state-2` (a `session-state-1` one an earlier version wrote
   * included), or that fails authentication under `key` (a wrong key, an
   * edited byte), is `SESSION_INVALID`; an authentic one that expired is
   * `SESSION_EXPIRED`. Authentication comes first, so an edited `expiresAt`
   * reads as the edit it is.
   */
  // oxlint-disable-next-line typescript/require-await -- async so a bad document rejects instead of throwing
  static async import(data: Uint8Array, options: SessionStateKeyOptions): Promise<SessionState> {
    rejectUnknownOptions('SessionState.import', options, KEY_OPTION_KEYS);
    const key = requireKey(options, 'SessionState.import');
    if (!(data instanceof Uint8Array)) throw new TestError('INVALID_ARGUMENT', 'SessionState.import data must be a Uint8Array');
    const document = parseDocument(new TextDecoder().decode(data));
    const payload = openSessionPayload(document, key, {
      authFailed: 'the session state failed authentication: a different key, or the document was changed',
      invalidPayload: 'the session state has an unexpected payload',
    });
    if (document.expiresAt !== undefined && Date.parse(document.expiresAt) <= Date.now()) {
      throw new ConfigurationError('SESSION_EXPIRED', 'the session state is expired');
    }
    return new SessionState(
      { engine: document.engine, platform: document.platform, appIdentity: document.appIdentity },
      {
        state: {
          data: payloadData(payload),
          ...(document.expiresAt === undefined ? {} : { expiresAt: document.expiresAt }),
        },
        secrets: payload.secrets,
      },
    );
  }

  /** A state a session just captured. */
  static captured(identity: StateIdentity, state: EngineStorageData, secrets: SavedSecrets): SessionState {
    return new SessionState(identity, { state, secrets });
  }
}

/**
 * What a host restores from `state`, checked against the host's own identity:
 * another engine, platform, or app is `SESSION_MISMATCH`, an expired state
 * `SESSION_EXPIRED`.
 */
export function restoredStateFor(state: unknown, host: StateIdentity): RestoredState {
  const entry = state instanceof SessionState ? held.get(state) : undefined;
  if (entry === undefined) throw new TestError('INVALID_ARGUMENT', 'newSession state must be a SessionState from saveState() or SessionState.import()');
  const { identity, saved } = entry;
  if (identity.engine !== host.engine || identity.platform !== host.platform) {
    throw new ConfigurationError(
      'SESSION_MISMATCH',
      `the session state was saved on engine ${identity.engine} (${identity.platform}), and this host runs ${host.engine} (${host.platform}); a state restores only on the engine and platform that saved it`,
    );
  }
  if (identity.appIdentity !== host.appIdentity) {
    throw new ConfigurationError(
      'SESSION_MISMATCH',
      `the session state was saved for ${identity.app ?? 'another app'}, and this host drives ${host.app ?? 'an app with no URL or bundle id'}; a state restores only on the app it was saved for. ` +
        'When both are one app at two addresses, give both hosts the same app.identity',
    );
  }
  if (saved.state.expiresAt !== undefined && Date.parse(saved.state.expiresAt) <= Date.now()) {
    throw new ConfigurationError('SESSION_EXPIRED', 'the session state is expired');
  }
  return saved;
}

function requireKey(options: SessionStateKeyOptions | undefined, api: string): Buffer {
  const key: unknown = options?.key;
  if (!(key instanceof Uint8Array) || key.byteLength !== KEY_BYTES) {
    throw new TestError('INVALID_ARGUMENT', `${api} key must be a Uint8Array of ${KEY_BYTES} bytes, such as crypto.randomBytes(${KEY_BYTES})`);
  }
  return Buffer.from(key);
}

const isString = (value: unknown): value is string => typeof value === 'string';
/** A string of `min` to `max` UTF-16 units, as JSON Schema's `minLength` and `maxLength` count them for these ASCII fields. */
const isBoundedString = (value: unknown, min: number, max: number): value is string => isString(value) && value.length >= min && value.length <= max;

/** What `schema/session-state-v2.schema.json` pins, checked before the document is decrypted or its dates read. */
const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schemaVersion', 'engine', 'platform', 'appIdentity', 'createdAt', 'expiresAt', 'secrecy', 'state']);
const STATE_KEYS: ReadonlySet<string> = new Set(['algorithm', 'iv', 'tag', 'ciphertext']);
const APP_IDENTITY_PATTERN = /^[a-f0-9]{64}$/u;
const TIMESTAMP_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u;
/** A 12-byte IV and a 16-byte tag in base64. */
const IV_PATTERN = /^[A-Za-z0-9+/]{16}$/u;
const TAG_PATTERN = /^[A-Za-z0-9+/]{22}==$/u;
/** The base64 of 64 MiB, the most ciphertext `schema/session-state-v2.schema.json` admits: 48 MiB of state, base64 in the payload. */
const CIPHERTEXT_MAX_CHARS = 89_478_488;

const mebibytes = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '');

/**
 * Whether `text` is padded base64, checked one character at a time: a
 * regular expression with a repeated group overflows the stack on a
 * ciphertext of a few megabytes.
 */
function isBase64(text: string): boolean {
  if (text.length % 4 !== 0) return false;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  for (let index = 0; index < text.length - padding; index += 1) {
    const code = text.charCodeAt(index);
    const alphanumeric = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (!alphanumeric && code !== 43 && code !== 47) return false;
  }
  return true;
}

const onlyKeys = (value: object, allowed: ReadonlySet<string>): boolean => Object.keys(value).every((name) => allowed.has(name));
const isTimestamp = (value: unknown): value is string => isString(value) && TIMESTAMP_PATTERN.test(value) && Number.isFinite(Date.parse(value));

/** Parses a document's clear part; anything `export` would not have written is `SESSION_INVALID`. */
function parseDocument(text: string): StateDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new ConfigurationError('SESSION_INVALID', 'the session state is not valid JSON', { cause });
  }
  const document = parsed as Partial<StateDocument> | null;
  if (isRecord(parsed) && parsed['schemaVersion'] === 'session-state-1') {
    throw new ConfigurationError(
      'SESSION_INVALID',
      'the session state is a session-state-1 document, which an @e2e-dev/core release before engine contract 2 exported; this release reads only session-state-2. Save the state again with saveState() and export it',
    );
  }
  const state = typeof document?.state === 'object' ? document.state as Partial<StateDocument['state']> | null : undefined;
  const names: unknown = isRecord(document?.secrecy) ? document.secrecy['names'] : undefined;
  if (
    !isRecord(document) || !onlyKeys(document, DOCUMENT_KEYS) ||
    document.schemaVersion !== 'session-state-2' ||
    !isBoundedString(document.engine, 1, 256) || !isBoundedString(document.platform, 1, 128) ||
    !isString(document.appIdentity) || !APP_IDENTITY_PATTERN.test(document.appIdentity) ||
    !isTimestamp(document.createdAt) || (document.expiresAt !== undefined && !isTimestamp(document.expiresAt)) ||
    !isRecord(document.secrecy) || !onlyKeys(document.secrecy, new Set(['names'])) ||
    !Array.isArray(names) || !names.every((name) => isBoundedString(name, 1, Number.POSITIVE_INFINITY)) || new Set(names).size !== names.length ||
    !isRecord(state) || !onlyKeys(state, STATE_KEYS) ||
    state.algorithm !== 'A256GCM' ||
    !isString(state.iv) || !IV_PATTERN.test(state.iv) || !isString(state.tag) || !TAG_PATTERN.test(state.tag) ||
    !isBoundedString(state.ciphertext, 4, CIPHERTEXT_MAX_CHARS) || !isBase64(state.ciphertext)
  ) {
    throw new ConfigurationError('SESSION_INVALID', 'the session state is not a session-state-2 document');
  }
  return document as StateDocument;
}
