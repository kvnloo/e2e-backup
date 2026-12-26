---
"@e2e-dev/mobile": patch
"@e2e-dev/argent-cloud": patch
"@e2e-dev/browserstack": patch
"@e2e-dev/e2b": patch
"@e2e-dev/limrun": patch
"@e2e-dev/revyl": patch
"@e2e-dev/testmu": patch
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

Mobile and the device providers pin agent-device 0.22.10. Argent Cloud accepts this version and verifies its runner release.
