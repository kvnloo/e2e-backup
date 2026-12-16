---
'e2e': patch
---

Add function entries to `services` that can read services listed before them, and export `ServiceFactories` to type the `services` argument.

```ts
interface Services extends Partial<ServiceValues<typeof services>> {}

const services = {
  backend,
  seed: ({ services }) =>
    defineService({
      async *start() {
        yield { user: await services.backend?.createUser('ada') };
      },
    }),
} satisfies ServiceFactories<Services>;

export default defineConfig({ services, targets: [{ engine: web() }] });
```

See [Use a service in another service](https://e2e.com/docs/services#use-a-service-in-another-service).
