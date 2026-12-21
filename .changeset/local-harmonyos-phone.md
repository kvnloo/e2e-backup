---
"@e2e-dev/mobile": patch
---

Add `mobile({ platform: 'harmonyos' })` to run taps, app restarts and screenshots against an installed app on one local phone.

```ts
{
  engine: mobile({ platform: 'harmonyos', device: 'HDC-A' }),
  app: { bundleId: 'com.example.e2ecounter' },
}
```

See [local HarmonyOS phones](https://e2e.com/docs/mobile#local-harmonyos-phone).
