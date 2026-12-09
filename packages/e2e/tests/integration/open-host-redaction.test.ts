/** Nothing a hosted session learns about a secret reaches the external runner or another host. */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { EngineHandle } from '@e2e-dev/core/lib/engine/index';
import type { E2EHost } from '../../src/runner.ts';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { contentsUnder } from '../helpers/run-project.ts';
import { installFakeLoopModel } from '../helpers/fake-loop-model.ts';
import { registerProviderKey } from '@e2e-dev/core/lib/run/secrecy';
import { credentials, ENGINES, gate, hostHarness, openHost, sdkModule, secrets, type GadgetFixtures } from '../helpers/open-host.ts';

describe('openHost: redaction', { timeout: 60_000 }, () => {
  const { host, config, dir } = hostHarness();

  it('redacts session opening errors before an external runner can report them', async () => {
    const plaintext = 'opening-static-secret-19JX';
    const fake = createFakeEngine({
      onOpen: () => {
        throw new Error(`start failed with ${plaintext}`, { cause: new Error(`nested cause ${plaintext}`) });
      },
    });
    const opened = await host(fake.engine, { config: config(fake.engine, { secrets: { openingToken: plaintext } }) });
    const error: unknown = await opened.openSession({ name: 'failed launch' }).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ category: 'infrastructure', code: 'ENGINE_FAILURE' });
    expect(inspect(error, { depth: 10 })).not.toContain(plaintext);
    expect(JSON.stringify(error)).not.toContain(plaintext);
    expect((error as Error).cause).toBeUndefined();
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 0 });
  });

  it('redacts a provider-valued basicAuth password an opening error quotes before an external runner can report them', async () => {
    const plaintext = 'opening-provider-secret-27KQ';
    const encoded = Buffer.from(`ada:${plaintext}`).toString('base64');
    const fake = createFakeEngine({
      onOpen: ({ basicAuth }) => {
        const header = Buffer.from(`${basicAuth?.username}:${basicAuth?.password}`).toString('base64');
        throw new Error(`start failed with ${basicAuth?.password} (${header})`, { cause: new Error(`nested cause ${basicAuth?.password}`) });
      },
    });
    const opened = await host(fake.engine, {
      config: {
        targets: [{ name: 'kiosk', engine: fake.engine, app: { ...FAKE_APP, basicAuth: { username: 'ada', password: secrets.get('openingToken') } } }],
        secrets: { openingToken: () => plaintext },
      },
    });
    const error: unknown = await opened.openSession({ name: 'failed launch' }).catch((cause: unknown) => cause);
    expect(fake.opens[0]?.basicAuth).toEqual({ username: 'ada', password: plaintext });
    expect(error).toMatchObject({ category: 'infrastructure', code: 'ENGINE_FAILURE' });
    for (const text of [inspect(error, { depth: 10 }), JSON.stringify(error)]) {
      expect(text).not.toContain(plaintext);
      expect(text).not.toContain(encoded);
    }
    expect((error as Error).cause).toBeUndefined();
    expect(fake.stats()).toMatchObject({ opens: 1, closes: 1, disposes: 0 });
  });

  it('throws an agent step\'s provider failure redacted and without its raw cause', async () => {
    const key = 'sk-hosted-echo-6d1f9a3c8e2b4705';
    registerProviderKey('hosted.echo-key', key);
    const model = installFakeLoopModel(() => {
      throw Object.assign(new Error(`Incorrect API key provided: ${key}`), { responseBody: JSON.stringify({ error: key }) });
    });
    const fake = createFakeEngine();
    const opened = await host(fake.engine, { config: config(fake.engine, { agents: { default: { model } } }) });
    const session = await opened.openSession({ name: 'provider echo' });
    const error: unknown = await session.fixtures.agent.act('look around').catch((cause: unknown) => cause);
    await session.close();
    expect(error).toMatchObject({ code: 'MODEL_PROVIDER_FAILED' });
    expect(String((error as Error).message)).toContain('<secret:hosted.echo-key>');
    expect(inspect(error, { depth: 10 })).not.toContain(key.slice(-12));
    expect((error as Error).cause).toBeUndefined();
  });

  it('redacts static secrets from host initialization errors', async () => {
    const plaintext = 'host-init-secret-81XX';
    const fake = createFakeEngine({ onStart: () => { throw new Error(`init failed ${plaintext}`); } });
    const error: unknown = await openHost({ cwd: dir(), env: {}, config: config(fake.engine, { secrets: { initToken: plaintext } }) }).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ category: 'infrastructure', code: 'ENGINE_FAILURE' });
    expect(inspect(error, { depth: 10 })).not.toContain(plaintext);
    // A start that threw returned no worker to dispose.
    expect(fake.events).toEqual(['start']);
  });

  it('redacts provider values a session resolved from the failures and notices of releasing what prepare provisioned', async () => {
    const plaintext = 'provider-finish-secret-8Zq-22';
    let finishes = 0;
    const notices: string[] = [];
    const fake = createFakeEngine({ scene: () => [{ id: 'token', role: 'textbox', name: 'Token', value: '' }] });
    const engine: EngineHandle = { ...fake.engine, async prepare(options) {
      return {
        async dispose() {
          finishes += 1;
          options.onNotice(`releasing ${plaintext}`);
          throw new Error(`finish refused ${plaintext}`);
        },
      };
    } };
    const opened = await host(engine, {
      config: config(engine, { secrets: { finishToken: () => plaintext } }),
      onNotice: (_target, message) => notices.push(message),
    });
    const session = await opened.openSession({ name: 'resolved during the session' });
    await session.fixtures.app.open();
    await session.fixtures.screen.getByRole('textbox', 'Token').fill(secrets.get('finishToken'));
    expect(fake.callsOf(0, 'perform')).toContainEqual(expect.objectContaining({ action: expect.objectContaining({ value: plaintext }) }));
    expect(await session.close()).toEqual([]);
    const failures = await opened.close();
    expect(failures).toHaveLength(1);
    expect(failures[0]?.message).toContain('finish refused');
    expect(failures[0]?.message).toContain('<secret:finishToken>');
    expect(JSON.stringify(failures)).not.toContain(plaintext);
    expect(await opened.close()).toEqual(failures);
    await expect(opened[Symbol.asyncDispose]()).rejects.toMatchObject({
      message: expect.not.stringContaining(plaintext),
    });
    expect(finishes).toBe(1);
    for (const [file, content] of contentsUnder(path.join(dir(), '.e2e'))) {
      expect(file).not.toContain(plaintext);
      expect(content, file).not.toContain(plaintext);
    }
    expect(notices.join('\n')).toContain('releasing <secret:finishToken>');
    expect(notices.join('\n')).not.toContain(plaintext);
  });

  it.each(['short', '180-character'] as const)('never puts a %s provider-valued session name in paths or a clipped trace title', async (length) => {
    const plaintext = length === 'short' ? 'provider-path-secret-5Jx-12' : 'ProviderTitleSecret-'.repeat(10).slice(0, 180);
    if (length === '180-character') expect(plaintext).toHaveLength(180);
    const fake = createFakeEngine({ scene: () => [{ id: 'token', role: 'textbox', name: 'Token', value: '' }] });
    const opened = await host(fake.engine, { config: config(fake.engine, { secrets: { titleToken: () => plaintext } }) });
    const directories: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const session = await opened.openSession({ name: `${plaintext} readable suffix` });
      // The session resolves the provider value before its trace is written.
      await session.fixtures.app.open();
      await session.fixtures.screen.getByRole('textbox', 'Token').fill(secrets.get('titleToken'));
      expect(fake.callsOf(index, 'perform').at(-1)?.action).toMatchObject({ value: plaintext });
      const segment = path.relative(path.join(dir(), '.e2e', 'results', 'host'), session.artifactsDir);
      expect(segment.split(path.sep)).toHaveLength(1);
      expect(segment).toMatch(/^host-session-[a-f0-9]+$/);
      expect(session.artifactsDir.toLowerCase()).not.toContain(plaintext.slice(0, 18).toLowerCase());
      expect(session.tracePath).toBe(path.join(session.artifactsDir, 'trace.md'));
      expect(await session.close()).toEqual([]);
      const trace = readFileSync(session.tracePath, 'utf8');
      expect(trace).toContain('secret:titleToken');
      expect(trace).toContain('readable suffix');
      expect(trace).not.toContain(plaintext);
      expect(trace).not.toContain(plaintext.slice(0, 18));
      directories.push(session.artifactsDir);
    }
    expect(directories[0]).not.toBe(directories[1]);
    for (const [file, content] of contentsUnder(path.join(dir(), '.e2e'))) {
      expect(file.toLowerCase()).not.toContain(plaintext.slice(0, 18).toLowerCase());
      expect(content, file).not.toContain(plaintext.slice(0, 18));
    }
  });

  it.each(['before A opens', 'while A is live'] as const)('keeps A credentials and secrets isolated when B is constructed %s', async (timing) => {
    const first = createFakeEngine({
      scene: () => [{ id: 'token', role: 'textbox', name: 'Token', value: '' }],
      onOpen: () => {
        expect(credentials.user('registryAccount').username).toBe('account-A');
        expect(secrets.get('onlyA').name).toBe('onlyA');
      },
    });
    const second = createFakeEngine({
      scene: () => [{ id: 'token', role: 'textbox', name: 'Token', value: '' }],
    });
    const a = await host(first.engine, { config: config(first.engine, {
      credentials: {
        registryAccount: { username: 'account-A', password: 'registry-password-A-91' },
      },
      secrets: { onlyA: 'registry-token-A-91' },
    }) });
    const openB = () => host(second.engine, { config: config(second.engine, {
      credentials: { registryAccount: { username: 'account-B', password: 'registry-password-B-42' } },
      secrets: { onlyB: 'registry-token-B-42' },
    }) });
    let b: E2EHost<GadgetFixtures> | undefined;
    if (timing === 'before A opens') b = await openB();
    const sessionA = await a.openSession({ name: 'registry A' });
    if (timing === 'while A is live') b = await openB();
    expect(credentials.user('registryAccount').username).toBe('account-A');
    expect(secrets.get('onlyA').purpose).toBe('generic-secret');
    await sessionA.fixtures.app.open();
    await sessionA.fixtures.screen.getByRole('textbox', 'Token').fill(secrets.get('onlyA'));
    await expect(sessionA.fixtures.screen.getByRole('textbox', 'Token').fill(secrets.get('onlyB'))).rejects.toMatchObject({
      code: 'SECRET_UNAVAILABLE',
    });
    expect(first.callsOf(0, 'perform')).toContainEqual(expect.objectContaining({
      action: expect.objectContaining({ kind: 'fill', value: 'registry-token-A-91' }),
    }));
    expect(await sessionA.close()).toEqual([]);
    const sessionB = await b!.openSession({ name: 'registry B' });
    expect(credentials.user('registryAccount').username).toBe('account-B');
    await sessionB.fixtures.app.open();
    await sessionB.fixtures.screen.getByRole('textbox', 'Token').fill(secrets.get('onlyB'));
    await expect(sessionB.fixtures.screen.getByRole('textbox', 'Token').fill(secrets.get('onlyA'))).rejects.toMatchObject({
      code: 'SECRET_UNAVAILABLE',
    });
    expect(second.callsOf(0, 'perform')).toContainEqual(expect.objectContaining({
      action: expect.objectContaining({ kind: 'fill', value: 'registry-token-B-42' }),
    }));
    expect(await sessionB.close()).toEqual([]);
  });

  it.each(['alone', 'dormant A', 'live A'] as const)('evaluates B file-config secret references independently with %s', async (timing) => {
    const first = createFakeEngine({
      scene: () => [{ id: 'token', role: 'textbox', name: 'Token', value: '' }],
    });
    let a: E2EHost<GadgetFixtures> | undefined;
    let sessionA: Awaited<ReturnType<E2EHost<GadgetFixtures>['openSession']>> | undefined;
    if (timing !== 'alone') {
      a = await host(first.engine, { config: config(first.engine, {
        secrets: { onlyA: 'file-registry-value-A' },
        credentials: { registryAccount: { username: 'account-A', password: 'file-password-value-A' } },
      }) });
      if (timing === 'live A') sessionA = await a.openSession({ name: 'A during config evaluation' });
    }
    const entered = gate();
    const proceed = gate();
    const shared: Record<string, unknown> = { entered, proceed };
    const second = createFakeEngine({ scene: () => [{ id: 'token', role: 'textbox', name: 'Token', value: '' }] });
    shared.two = second.engine;
    (globalThis as Record<string, unknown>)[ENGINES] = shared;
    const filename = path.join(dir(), 'registry-config.mts');
    writeFileSync(filename, `import { secrets } from ${JSON.stringify(sdkModule)};
      const shared = globalThis.${ENGINES};
      shared.token = secrets.get('onlyB');
      shared.entered.resolve();
      await shared.proceed.promise;
      export default {
        secrets: { onlyB: 'file-registry-value-B' },
        targets: [{ name: 'kiosk', engine: shared.two, app: ${JSON.stringify(FAKE_APP)} }]
      };`);
    const opening = host(second.engine, { config: filename });
    try {
      await Promise.race([entered.promise, opening.then(() => undefined)]);
      if (a !== undefined) {
        expect(credentials.user('registryAccount').username).toBe('account-A');
      }
      if (sessionA !== undefined) {
        await sessionA.fixtures.app.open();
        await expect(sessionA.fixtures.screen.getByRole('textbox', 'Token').fill(secrets.get('onlyB'))).rejects.toMatchObject({
          code: 'SECRET_UNAVAILABLE',
        });
      }
    } finally {
      proceed.resolve();
    }
    const b = await opening;
    if (sessionA !== undefined) {
      await sessionA.fixtures.screen.getByRole('textbox', 'Token').fill(secrets.get('onlyA'));
      await sessionA.close();
    }
    const sessionB = await b.openSession({ name: 'B own file-config reference' });
    // The reference B's config took while it loaded resolves to B's value.
    await sessionB.fixtures.app.open();
    await sessionB.fixtures.screen.getByRole('textbox', 'Token').fill(shared.token as ReturnType<typeof secrets.get>);
    expect(second.callsOf(0, 'perform').at(-1)?.action).toMatchObject({ value: 'file-registry-value-B' });
    expect(await sessionB.close()).toEqual([]);
  });
});
