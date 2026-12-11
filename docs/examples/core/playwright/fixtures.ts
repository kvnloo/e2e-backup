import { test as base } from '@playwright/test';
import { launch, type CoreContext } from '@e2e-dev/core';
import { mobile, type MobileEngine } from '@e2e-dev/mobile/engine';
import { gateway } from 'ai';

type Device = CoreContext<MobileEngine>;

export const test = base.extend<{ device: Device }, { e2eDevice: Device }>({
  e2eDevice: [async ({}, use) => {
    await using device = await launch(mobile({ platform: 'android' }), {
      app: { bundleId: 'com.example.shop' },
      agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
      cache: { dir: '.e2e/cache' },
    });
    await use(device);
  }, { scope: 'worker' }],

  device: async ({ e2eDevice }, use, testInfo) => {
    await e2eDevice.storage.clear();
    await e2eDevice.app.open();
    await use(e2eDevice);
    if (testInfo.status !== testInfo.expectedStatus) {
      const shot = await e2eDevice.screen.screenshot('failure');
      await testInfo.attach('e2e screenshot', { path: shot, contentType: 'image/png' });
    }
  },
});
