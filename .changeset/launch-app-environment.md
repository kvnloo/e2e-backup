---
'@e2e-dev/core': patch
---

Add `environment` to `launch()` and `prepare()` so you can share replay recordings between localhost and preview deployments of the same app.

```ts
await using context = await launch(web({ app: { url: 'https://preview.example.com' } }), {
  identity: 'shop',
  environment: 'test',
  cache: 'read-only',
});
```

See [`identity` and `environment`](https://e2e.com/docs/reference/core#identity).
