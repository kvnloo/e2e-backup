import { test } from './fixtures.ts';

test('turns on dark mode', async ({ device }, testInfo) => {
  await device.agent.act('open settings and turn on dark mode', {
    cacheKey: testInfo.titlePath.join(' > '),
  });
  await device.screen.getByRole('switch', 'Dark mode', { checked: true }).waitFor();
});
