import { test } from '@e2e-dev/mobile';
import { expect } from 'e2e';

test('Wikipedia home screen', async ({ screen }) => {
  await expect(screen.getByText('Search Wikipedia').first()).toBeVisible();
});
