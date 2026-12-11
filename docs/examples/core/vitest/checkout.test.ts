import { expect, test as base } from 'vitest';
import { launch, type CoreContext } from '@e2e-dev/core';
import { createAgent } from '@e2e-dev/core/agent';
import { web, type WebEngine } from '@e2e-dev/web/engine';
import { gateway } from 'ai';

const test = base.extend<{ shop: CoreContext<WebEngine> }>({
  shop: [async ({}, use) => {
    await using shop = await launch(web(), { app: { url: 'http://127.0.0.1:3000' } });
    await use(shop);
  }, { scope: 'file' }],
});

test('applies a coupon', async ({ shop, signal, task }) => {
  await using context = await shop.create({ signal });
  const agent = createAgent(context, {
    model: gateway('anthropic/claude-sonnet-5-5'),
    cache: { dir: '.e2e/cache' },
  });

  await context.screen.navigate('/products/A-1001');
  await agent.act('add the item to the cart and apply SAVE10', {
    cacheKey: task.name,
  });
  await context.screen.getByRole('button', /pay now/i).waitFor();
  const total = await context.screen.getByTestId('order-total').textContent();
  expect(total).toContain('$90');
});
