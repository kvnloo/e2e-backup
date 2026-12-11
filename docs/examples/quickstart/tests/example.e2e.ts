import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('app opens', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.locator('body')).toBeVisible();
});
