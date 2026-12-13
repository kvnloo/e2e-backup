---
"@e2e-dev/mobile": patch
---

Add `externallyManaged` to `mobile()` to run tests in an agent-device session that another tool already opened, without booting, preparing, or closing it.

```ts
mobile({ platform: 'ios', session: 'checkout-sim', externallyManaged: true });
```

See [externallyManaged](https://e2e.com/docs/reference/mobile#externallymanaged).
