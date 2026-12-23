import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readIosBundleId, resolveIosSimulatorRunner } from '../../src/provider-entry.ts';

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'e2e-mobile-provider-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('reads the bundle id of an app bundle, and none from anything else', async () => {
  const app = path.join(dir, 'Demo.app');
  mkdirSync(app);
  writeFileSync(path.join(app, 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.demo</string></dict></plist>');
  expect(await readIosBundleId(app)).toBe('com.example.demo');
  expect(await readIosBundleId(path.join(dir, 'Demo.ipa'))).toBeUndefined();
});

describe('resolveIosSimulatorRunner', () => {
  const FILE = 'Products/Runner.app/Runner';

  function runner({ contents = 'binary', runnerApp = 'Products/Runner.app' } = {}): string {
    const root = path.join(dir, 'ios-runner');
    mkdirSync(path.join(root, 'Products/Runner.app'), { recursive: true });
    writeFileSync(path.join(root, FILE), contents);
    writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
      protocol: 3,
      simulator: { productsDir: 'Products', runnerApp, bundleId: 'dev.e2e.runner', files: { [FILE]: createHash('sha256').update('binary').digest('hex') } },
    }));
    return root;
  }

  it('finds the first directory with a runner', async () => {
    const root = runner();
    expect(await resolveIosSimulatorRunner([path.join(dir, 'missing'), root])).toEqual({
      productsDir: path.join(root, 'Products'),
      runnerAppPath: path.join(root, 'Products/Runner.app'),
      bundleId: 'dev.e2e.runner',
      protocol: 3,
    });
  });

  it('refuses a runner whose files changed, or that points outside its directory', async () => {
    await expect(resolveIosSimulatorRunner([runner({ contents: 'tampered' })])).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED', message: expect.stringContaining('does not match its digest') });
    await expect(resolveIosSimulatorRunner([runner({ runnerApp: '../elsewhere' })])).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED' });
    mkdirSync(path.join(dir, 'elsewhere'));
    const root = runner({ runnerApp: 'linked' });
    symlinkSync(path.join(dir, 'elsewhere'), path.join(root, 'linked'));
    await expect(resolveIosSimulatorRunner([root])).rejects.toMatchObject({ message: expect.stringContaining('outside the runner directory') });
  });

  it('says what to install when no runner is packaged', async () => {
    await expect(resolveIosSimulatorRunner([dir])).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED', message: expect.stringContaining('install @e2e-dev/mobile-experimental-darwin-arm64') });
  });
});
