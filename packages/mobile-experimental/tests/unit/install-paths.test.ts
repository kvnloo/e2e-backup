import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launch } from '@e2e-dev/core';
import { afterEach, expect, it } from 'vitest';
import { mobile } from '../../src/engine-entry.ts';
import type { DeviceProvider } from '../../src/provider.ts';
import { createFakeDriver } from '../helpers/fake-driver.ts';

let cwd: string | undefined;

afterEach(() => {
  if (cwd !== undefined) rmSync(cwd, { recursive: true, force: true });
  cwd = undefined;
});

it.each([{ reinstall: false }, { reinstall: true }])('resolves a build against the project, and leaves an absolute path to a leased device, with %o', async (options) => {
  cwd = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-install-'));
  const projectBuild = path.join(cwd, 'app.apk');
  writeFileSync(projectBuild, 'build');
  const hostedBuild = path.join(cwd, 'hosted.apk');
  const bundleId = 'com.example.app';
  const fake = createFakeDriver('android');
  const device: DeviceProvider = {
    name: 'scripted cloud',
    acquire: async () => ({ id: 'lease-1', transport: { kind: 'custom', platform: 'android', data: {} } }),
    release: async () => undefined,
    connect: async () => fake.adapter(),
  };
  await using context = await launch(mobile({ platform: 'android', device, app: { bundleId, appPath: projectBuild } }), { cwd, timeout: 5_000 });
  const before = fake.calls.length;

  await expect(context.app.install('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(context.app.install('hosted.apk', options)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(fake.of('installApp', before)).toEqual([]);

  await expect(context.app.install('app.apk', options)).resolves.toEqual({ app: bundleId, bundleId });
  await expect(context.app.install(hostedBuild, options)).resolves.toEqual({ app: bundleId, bundleId });
  expect(fake.of('installApp', before)).toEqual([
    expect.objectContaining({ path: projectBuild, ...options }),
    expect.objectContaining({ path: hostedBuild, ...options }),
  ]);
});
