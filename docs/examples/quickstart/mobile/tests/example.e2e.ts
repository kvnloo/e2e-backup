import { test } from '@e2e-dev/mobile';
import { expect } from 'e2e';

test('Settings opens', async ({ screen }) => {
  await expect(screen.getByRole('button', 'General')).toBeVisible();
});
