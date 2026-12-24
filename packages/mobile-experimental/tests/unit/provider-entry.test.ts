import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readIosBundleId } from '../../src/provider-entry.ts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-provider-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('reads the bundle id of an app bundle, and none from anything else', async () => {
  const app = path.join(dir, 'Demo.app');
  mkdirSync(app);
  writeFileSync(path.join(app, 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.demo</string></dict></plist>');
  expect(await readIosBundleId(app)).toBe('com.example.demo');
  expect(await readIosBundleId(path.join(dir, 'Demo.ipa'))).toBeUndefined();
});
