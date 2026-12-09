/** `@e2e-dev/core`'s `SessionState`: encrypted export, authenticated import, and the host it restores on. */
import { createCipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { restoredStateFor, SessionState } from '@e2e-dev/core/lib/core/state';
import { canonicalJson } from '@e2e-dev/core/lib/internal/ids';

const identity = { engine: 'web', platform: 'web', appIdentity: 'a'.repeat(64) };
const key = new Uint8Array(32).fill(1);
const storage = new TextEncoder().encode(JSON.stringify({ cookies: [{ name: 'sid', value: 'cookie-value' }] }));
const captured = (expiresAt?: string) =>
  SessionState.captured(identity, { data: storage, ...(expiresAt === undefined ? {} : { expiresAt }) }, [['token', 'provider-token-value']]);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe('SessionState', () => {
  it('exports a session-state-2 document that names the host in the clear and holds nothing else readable', async () => {
    const bytes = await captured('2099-01-01T00:00:00Z').export({ key });
    const schema = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', '..', 'schema', 'session-state-v2.schema.json'), 'utf8')) as object;
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats.default(ajv);
    const validate = ajv.compile(schema);
    const document = JSON.parse(text(bytes)) as Record<string, unknown>;
    expect(validate(document), JSON.stringify(validate.errors)).toBe(true);
    expect(document).toMatchObject({ engine: 'web', platform: 'web', expiresAt: '2099-01-01T00:00:00.000Z', secrecy: { names: ['token'] } });
    expect(text(bytes)).not.toContain('cookie-value');
    expect(text(bytes)).not.toContain('provider-token-value');
  });

  it('round-trips under the same key and restores on a matching host', async () => {
    const restored = await SessionState.import(await captured().export({ key }), { key });
    expect(restored.engine).toBe('web');
    expect(restoredStateFor(restored, identity)).toEqual({
      state: { data: storage },
      secrets: [['token', 'provider-token-value']],
    });
  });

  it('round-trips a 4 MiB state', async () => {
    const large = new Uint8Array(4 * 1024 * 1024);
    for (let offset = 0; offset < large.length; offset += 65_536) large.set(randomBytes(65_536), offset);
    const state = SessionState.captured(identity, { data: large }, []);
    const restored = await SessionState.import(await state.export({ key }), { key });
    expect(Buffer.from(restoredStateFor(restored, identity).state.data).equals(Buffer.from(large))).toBe(true);
  });

  it('refuses to export a state larger than import reads back, and exports one just under it', async () => {
    // The payload holds the state in base64, so 48 MiB of state is the 64 MiB of ciphertext the schema admits.
    const over = SessionState.captured(identity, { data: new Uint8Array(48 * 1024 * 1024 + 1024) }, []);
    await expect(over.export({ key })).rejects.toMatchObject({ code: 'SESSION_INVALID', message: expect.stringMatching(/past the 64 MiB a session-state-2 document holds/) });
    const under = SessionState.captured(identity, { data: new Uint8Array(48 * 1024 * 1024 - 1024) }, []);
    await expect(SessionState.import(await under.export({ key }), { key })).resolves.toBeInstanceOf(SessionState);
  });

  it('refuses another key, an edited document, and something that is not one as SESSION_INVALID', async () => {
    const bytes = await captured().export({ key });
    await expect(SessionState.import(bytes, { key: new Uint8Array(32).fill(2) })).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    const edited = JSON.parse(text(bytes)) as { platform: string };
    edited.platform = 'ios';
    await expect(SessionState.import(new TextEncoder().encode(JSON.stringify(edited)), { key })).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    await expect(SessionState.import(new TextEncoder().encode('{}'), { key })).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    await expect(SessionState.import(new TextEncoder().encode('not json'), { key })).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    // An unknown field JSON parses to Infinity, which the canonical JSON the tag covers cannot hold.
    await expect(SessionState.import(new TextEncoder().encode(`{"note":1e400,${text(bytes).slice(1)}`), { key })).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    for (const field of ['iv', 'tag'] as const) {
      const malformed = JSON.parse(text(bytes)) as { state: Record<string, string> };
      malformed.state[field] = '';
      await expect(SessionState.import(new TextEncoder().encode(JSON.stringify(malformed)), { key }), field).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    }
  });

  it('refuses a session-state-1 document an earlier release exported, saying to save the state again', async () => {
    const fixture = readFileSync(path.join(import.meta.dirname, '..', '..', 'schema', 'fixtures', 'session-state-v1.valid.json'));
    await expect(SessionState.import(fixture, { key })).rejects.toMatchObject({
      code: 'SESSION_INVALID',
      message: expect.stringContaining('is a session-state-1 document, which an @e2e-dev/core release before engine contract 2 exported; this release reads only session-state-2'),
    });
  });

  it('refuses an authentic payload that is not JSON without quoting it in the error', async () => {
    const document = JSON.parse(text(await captured().export({ key }))) as { state: Record<string, string> };
    const clear = { ...document.state };
    delete clear.tag;
    delete clear.ciphertext;
    const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(clear.iv!, 'base64'));
    cipher.setAAD(Buffer.from(canonicalJson({ ...document, state: clear }), 'utf8'));
    const ciphertext = Buffer.concat([cipher.update('{"data": plaintext-marker', 'utf8'), cipher.final()]);
    const sealed = { ...document, state: { ...clear, tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') } };
    const error: unknown = await SessionState.import(new TextEncoder().encode(JSON.stringify(sealed)), { key }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: 'SESSION_INVALID', message: 'the session state has an unexpected payload' });
    // A JSON syntax error quotes the text it failed on, here the decrypted payload, so none is kept as the cause.
    expect((error as Error).cause).toBeUndefined();
  });

  it('takes a 32-byte key only', async () => {
    await expect(captured().export({ key: new Uint8Array(31) })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(captured().export({ key: 'secret' as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('refuses an expired state, and restores only on the engine, platform, and app it was captured on', async () => {
    const expired = captured('2001-01-01T00:00:00.000Z');
    await expect(SessionState.import(await expired.export({ key }), { key })).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(() => restoredStateFor(expired, identity)).toThrow(expect.objectContaining({ code: 'SESSION_EXPIRED' }));
    expect(() => restoredStateFor(captured(), { ...identity, appIdentity: 'b'.repeat(64) })).toThrow(expect.objectContaining({ code: 'SESSION_MISMATCH' }));
    expect(() => restoredStateFor(captured(), { ...identity, engine: 'mobile' })).toThrow(expect.objectContaining({ code: 'SESSION_MISMATCH' }));
    expect(() => restoredStateFor({ engine: 'web', platform: 'web' }, identity)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('authenticates before it reads expiresAt, so an edited expiry is SESSION_INVALID, not SESSION_EXPIRED', async () => {
    for (const [expiresAt, edit] of [['2099-01-01T00:00:00Z', '2001-01-01T00:00:00.000Z'], ['2001-01-01T00:00:00Z', '2099-01-01T00:00:00.000Z']] as const) {
      const document = JSON.parse(text(await captured(expiresAt).export({ key }))) as { expiresAt: string };
      document.expiresAt = edit;
      await expect(SessionState.import(new TextEncoder().encode(JSON.stringify(document)), { key }), edit).rejects.toMatchObject({
        code: 'SESSION_INVALID',
        message: expect.stringContaining('failed authentication'),
      });
    }
  });

  it('refuses an envelope the schema does not allow before it decrypts anything', async () => {
    const bytes = await captured('2099-01-01T00:00:00Z').export({ key });
    type Document = Record<string, unknown> & { state: Record<string, unknown>; secrecy: Record<string, unknown> };
    const edits: readonly [string, (document: Document) => void][] = [
      ['ciphertext not base64', (document) => void (document.state['ciphertext'] = '!!!!')],
      ['ciphertext with misplaced padding', (document) => void (document.state['ciphertext'] = 'ab=c')],
      ['ciphertext with three padding characters', (document) => void (document.state['ciphertext'] = 'a===')],
      ['ciphertext not a multiple of four', (document) => void (document.state['ciphertext'] = 'abcde')],
      ['ciphertext too short', (document) => void (document.state['ciphertext'] = '')],
      ['an empty engine', (document) => void (document['engine'] = '')],
      ['an engine past 256 characters', (document) => void (document['engine'] = 'w'.repeat(257))],
      ['a platform past 128 characters', (document) => void (document['platform'] = 'w'.repeat(129))],
      ['an app identity that is no digest', (document) => void (document['appIdentity'] = 'example.com')],
      ['a createdAt that is no timestamp', (document) => void (document['createdAt'] = 'yesterday')],
      ['an expiresAt that is no timestamp', (document) => void (document['expiresAt'] = '2099-01-01')],
      ['a secret named twice', (document) => void (document.secrecy['names'] = ['token', 'token'])],
      ['an empty secret name', (document) => void (document.secrecy['names'] = [''])],
      ['an unknown field', (document) => void (document['note'] = 'x')],
      ['an unknown state field', (document) => void (document.state['format'] = 'web-storage')],
    ];
    for (const [label, edit] of edits) {
      const document = JSON.parse(text(bytes)) as Document;
      edit(document);
      await expect(SessionState.import(new TextEncoder().encode(JSON.stringify(document)), { key }), label).rejects.toMatchObject({
        code: 'SESSION_INVALID',
        message: 'the session state is not a session-state-2 document',
      });
    }
  });
});
