---
'@e2e-dev/web': patch
---

Add `context.trackRequests()` to record matching page requests from every tab without intercepting them, and a `{ times }` option on `context.route()` to answer only the first matching requests.

```ts
const orders = await context.trackRequests({ method: 'POST', url: '**/api/orders' });
await screen.getByRole('button', 'Place order').tap();

const created = await orders.waitFor();
expect(created.response?.status).toBe(201);
expect(await created.response!.json()).toMatchObject({ status: 'created' });
await expect.poll(() => orders.count).toBe(1);

await context.route('**/api/retry', (route) => route.fulfill({ status: 503 }), { times: 2 });
```

See [trackRequests](https://e2e.com/docs/reference/web#trackrequests) and [route](https://e2e.com/docs/reference/web#route).
