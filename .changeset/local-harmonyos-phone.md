---
"@e2e-dev/mobile": patch
---

Add `mobile({ platform: 'harmonyos', app: { bundleId: 'com.example.app' } })` to test an installed app on one local phone. Tap controls, enter text, scroll, go back, restart the app and take screenshots with input fields masked.

```ts
{
  engine: mobile({
    platform: 'harmonyos',
    app: { bundleId: 'com.example.e2ecounter' },
    device: 'HDC-A',
  }),
}
```

See [local HarmonyOS phones](https://e2e.com/docs/mobile#local-harmonyos-phone).
