import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launch } from '@e2e-dev/core';
import type { EngineStorageData } from '@e2e-dev/core/engine';
import { packMobileStateBlob } from '../../src/state/codec.ts';
import type { StateCommandRunner } from '../../src/state/index.ts';
import { harness } from '../helpers/harness.ts';
import {
  bootStateHarness,
  cleanupTempDirs,
  createIosRunner,
  endAttempt,
  makeFakeSqlite,
  makeSimulatorLayout,
  makeTar,
  makeTempDir,
  startAttempt,
  stateCall,
} from '../helpers/state-fixtures.ts';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

describe('mobile session state lifecycle', () => {
  it('retains the cleanup receipt when uninstall hides a restored App Group', async () => {
    const groupId = 'group.com.example.shared';
    const sim = makeSimulatorLayout('UDID-1', 'APP-1', groupId);
    const defaults = new Map<string, string>();
    const installed = { ...sim, groups: new Map([[groupId, sim.groupDir!]]), defaults };
    const devices = new Map([['UDID-1', installed]]);
    const { runner, calls } = createIosRunner(devices);
    const options = { platform: 'ios' as const, bundleId: 'com.example.app', receiptDir: makeTempDir(), runner };
    const target = await bootStateHarness(options);
    const snapshot = await packMobileStateBlob({ platform: 'ios', appId: options.bundleId }, [
      { path: 'container.tar', data: Buffer.alloc(0) },
      { path: `app-groups/${groupId}/container.tar`, data: await makeTar([{ name: 'token', content: 'alice' }]) },
      { path: `app-groups/${groupId}/preferences/${groupId}.plist`, data: Buffer.from('<plist><dict><key>loggedIn</key><true/></dict></plist>') },
    ]);
    await target.handle.storage!.set(snapshot, stateCall());
    devices.clear();
    const resets = calls.filter((call) => call.includes('keychain UDID-1 reset')).length;
    await expect(endAttempt(target)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('App Group cleanup') });
    expect(calls.filter((call) => call.includes('keychain UDID-1 reset'))).toHaveLength(resets + 1);
    await expect(target.worker.dispose(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const token = path.join(sim.groupDir!, 'token');
    expect(readFileSync(token, 'utf8')).toBe('alice');
    expect(defaults.has(`${groupId}.plist`)).toBe(true);
    await expect(bootStateHarness({ ...options, runner: { ...runner, hostPlatform: 'linux' } })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE', message: expect.stringContaining('needs cleanup'),
    });
    devices.set('UDID-1', installed);
    await bootStateHarness(options);
    expect(existsSync(token)).toBe(false);
    expect(defaults.size).toBe(0);
  });

  it('retries failed secondary preference deletes before the next attempt', async () => {
    const sim = makeSimulatorLayout('UDID-PREFS', 'APP-PREFS');
    const suite = 'UITest Session.plist';
    const defaults = new Map([[suite, '<plist><dict><key>session</key><true/></dict></plist>']]);
    writeFileSync(path.join(sim.dataDir, 'Library', 'Preferences', suite), defaults.get(suite)!);
    const { runner, calls } = createIosRunner(new Map([['UDID-PREFS', { ...sim, defaults }]]), { failPreferenceDeleteOnce: suite });
    const target = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-PREFS', runner });
    await target.handle.storage!.get(stateCall());
    await expect(endAttempt(target)).rejects.toThrow(/could not clear stale iOS preferences/);
    expect(defaults.has(suite)).toBe(true);
    await startAttempt(target);
    expect(defaults.has(suite)).toBe(false);
    expect(calls.filter((call) => call.includes('defaults delete') && call.endsWith(suite))).toHaveLength(2);
    await endAttempt(target);
  });

  it('retries failed cleanup on open, scrubs after failed capture, and scrubs on dispose', async () => {
    const sim = makeSimulatorLayout('UDID-RETRY', 'APP-RETRY');
    writeFileSync(path.join(sim.dataDir, 'Documents', 'token.txt'), 'alice-secret');
    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-alice'));

    const { runner } = createIosRunner(
      new Map([['UDID-RETRY', { dataDir: sim.dataDir, keychainPath: sim.keychainPath }]]),
      { failKeychainResetCount: { remaining: 2 } },
    );
    const h = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-RETRY', runner });
    await h.handle.storage!.get(stateCall());

    await expect(endAttempt(h)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(startAttempt(h)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await startAttempt(h);
    expect(existsSync(sim.keychainPath)).toBe(false);

    writeFileSync(path.join(sim.dataDir, 'Documents', 'token.txt'), 'bob-secret');
    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-bob'));
    const failCap = createIosRunner(new Map([['UDID-RETRY', { dataDir: sim.dataDir, keychainPath: sim.keychainPath }]]), { backupReturnsUndefined: true });
    const hCap = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-RETRY', runner: failCap.runner });
    await expect(hCap.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await endAttempt(hCap);
    expect(existsSync(sim.keychainPath)).toBe(false);

    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-carol'));
    const failOnce = createIosRunner(new Map([['UDID-RETRY', { dataDir: sim.dataDir, keychainPath: sim.keychainPath }]]), { failKeychainResetCount: { remaining: 1 } });
    const hDisp = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-RETRY', runner: failOnce.runner });
    await hDisp.handle.storage!.get(stateCall());
    await expect(endAttempt(hDisp)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await hDisp.worker.dispose({ timeoutMs: 10_000, signal: new AbortController().signal });
    expect(existsSync(sim.keychainPath)).toBe(false);
  });

  it('retries failed cleanup when another session acquires the same local device', async () => {
    const sim = makeSimulatorLayout('UDID-1', 'APP-1');
    writeFileSync(sim.keychainPath, makeFakeSqlite('secret'));
    const { runner } = createIosRunner(new Map([['UDID-1', sim]]), { failKeychainResetCount: { remaining: 2 } });
    const options = { platform: 'ios' as const, bundleId: 'com.example.app', receiptDir: makeTempDir(), runner };
    const first = await bootStateHarness(options);
    await first.handle.storage!.get(stateCall());
    await expect(endAttempt(first)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(first.worker.dispose(stateCall())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(existsSync(sim.keychainPath)).toBe(true);
    await bootStateHarness({ ...options, slot: 1 });
    expect(existsSync(sim.keychainPath)).toBe(false);
  });

  it('rejects bad envelopes, display-name bundleIds, and unpinned apps without mutating', async () => {
    const sim = makeSimulatorLayout('UDID-1', 'APP-1');
    writeFileSync(path.join(sim.dataDir, 'Documents', 'keep.txt'), 'original');
    const { runner, calls } = createIosRunner(new Map([['UDID-1', { dataDir: sim.dataDir }]]));
    const h = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner });

    const rawArchive = async (manifest: unknown, extra: readonly { name: string; content: string }[] = []): Promise<EngineStorageData> => ({
      data: new Blob(
        [
          new Uint8Array(
            gzipSync(
              await makeTar([
                { name: 'manifest.json', content: JSON.stringify(manifest) },
                ...extra.map((e) => ({ name: e.name, content: e.content })),
              ]),
            ),
          ),
        ],
        { type: 'application/gzip' },
      ),
    });
    const badStates: EngineStorageData[] = [
      { data: new Blob(['not gzip'], { type: 'application/gzip' }) },
      await rawArchive({ format: 'SECRET_FORMAT_SENTINEL_999', version: 1, platform: 'ios', appId: 'com.example.app' }),
      await rawArchive({ format: 'mobile-app-state', version: 99, platform: 'ios', appId: 'com.example.app' }),
      await rawArchive(
        { format: 'mobile-app-state', version: 1, platform: 'ios', appId: 'com.example.app' },
        [{ name: 'container.tar', content: '' }, { name: 'secretKeyName.bin', content: 'x' }],
      ),
    ];
    for (const bad of badStates) {
      const err = await h.handle.storage!.set(bad, stateCall()).catch((cause: unknown) => cause);
      expect(err).toMatchObject({ code: 'INVALID_STATE' });
      const msg = (err as Error).message;
      expect(msg).not.toContain('secretKeyName');
      expect(msg).not.toContain('SECRET_FORMAT_SENTINEL_999');
    }
    const wrongPlatform = await packMobileStateBlob({ platform: 'android', appId: 'com.example.app' }, []);
    const wrongApp = await packMobileStateBlob({ platform: 'ios', appId: 'com.secret.SENTINEL_APP_999' }, []);
    await expect(h.handle.storage!.set(wrongPlatform, stateCall())).rejects.toMatchObject({
      code: 'INVALID_STATE', message: 'saved session is for platform "android", not "ios"',
    });
    await expect(h.handle.storage!.set(wrongApp, stateCall())).rejects.toMatchObject({
      code: 'INVALID_STATE', message: 'saved session is for a different app than "com.example.app"',
    });
    await endAttempt(h);
    expect(calls).toEqual([]);
    expect(readFileSync(path.join(sim.dataDir, 'Documents', 'keep.txt'), 'utf8')).toBe('original');

    const hDisplay = await bootStateHarness({ platform: 'ios', bundleId: 'Settings', runner });
    await expect(hDisplay.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const hUnpinned = await bootStateHarness({ platform: 'ios', appPath: './build/MyApp.app', pinned: false, runner });
    await expect(hUnpinned.handle.storage!.get(stateCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('round-trips a storage Blob through @e2e-dev/core launch() and honors cancellation/timeout', async () => {
    const sim = makeSimulatorLayout('UDID-CORE', 'APP-CORE');
    writeFileSync(path.join(sim.dataDir, 'Documents', 'auth.txt'), 'signed-in-user');
    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-signed-in'));
    const defaults = new Map([['com.example.core.plist', '<?xml version="1.0"?><plist version="1.0"><dict><key>user</key><string>alice</string></dict></plist>']]);
    const { runner } = createIosRunner(new Map([['UDID-CORE', { dataDir: sim.dataDir, keychainPath: sim.keychainPath, defaults }]]));

    const h = harness({ platform: 'ios', bundleId: 'com.example.core' }, true, runner);
    h.fake.list('UDID-CORE');

    await using first = await launch(h.engine);
    const storage = await first.storage.get();
    await first.dispose();
    expect(existsSync(path.join(sim.dataDir, 'Documents', 'auth.txt'))).toBe(false);

    await using second = await launch(h.engine, { storage });
    expect(readFileSync(path.join(sim.dataDir, 'Documents', 'auth.txt'), 'utf8')).toBe('signed-in-user');
    expect(defaults.get('com.example.core.plist')).toContain('alice');
    await second.dispose();
    expect(existsSync(path.join(sim.dataDir, 'Documents', 'auth.txt'))).toBe(false);

    const hangingRunner: StateCommandRunner = {
      hostPlatform: 'darwin',
      execText: (_f, _a, { signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true })),
      execBuffer: async () => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: '' }),
      execWithStdin: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      backupSqlite: async () => undefined,
    };
    const hHang = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner: hangingRunner });
    const abort = new AbortController();
    abort.abort();
    await expect(hHang.handle.storage!.get(stateCall(5_000, abort.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(hHang.handle.storage!.get(stateCall(25))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });
});
