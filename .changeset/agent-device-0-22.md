---
'@e2e-dev/e2b': minor
'@e2e-dev/limrun': minor
'@e2e-dev/revyl': minor
'@e2e-dev/testmu': minor
'@e2e-dev/browserstack': minor
---

**Breaking:** Require `@e2e-dev/mobile` 0.14.0 or newer so the engine and providers use the same `agent-device` version (0.22.4).

BrowserStack and Limrun now load their providers from `@agent-device/browserstack` and `@agent-device/limrun`. Each lease loads its plugin in a separate daemon home.

#### Migration

Update the mobile engine alongside your provider.

```diff
- "@e2e-dev/mobile": "^0.13.1"
+ "@e2e-dev/mobile": "^0.14.0"
```
