---
'@e2e-dev/mobile-experimental': patch
---

Add `device: 'apksim:<instance>'` to run an Android app on macOS or Linux without an emulator, through the Android CLI's `apksim`.

```ts
mobile({ platform: 'android', device: 'apksim:demo', app: { bundleId: 'com.example.app' } });
```

The app runs as you with no sandbox, so an instance is used only when you name it. See [the package README](https://github.com/e2e-inc/e2e/tree/main/packages/mobile-experimental#android-apps-without-an-emulator-apksim).
