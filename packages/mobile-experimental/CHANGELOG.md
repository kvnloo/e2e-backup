# @e2e-dev/mobile-experimental

## 0.1.0

### Minor Changes

- **Release:** Add `@e2e-dev/mobile-experimental`, an experimental iOS and Android engine that drives devices through a native driver in the test process, with no daemon. ([#4274](https://github.com/e2e-inc/e2e/pull/4274))
  
  ```ts
  import { mobile } from '@e2e-dev/mobile-experimental';
  
  targets: [{ name: 'iphone', engine: mobile({ platform: 'ios', app: { bundleId: 'com.apple.Preferences' } }) }];
  ```
  
  It takes the same options as `@e2e-dev/mobile` for local devices, on macOS, Linux x64 (glibc), and Windows x64. To run an Android app on macOS or Linux without an emulator, set `device: 'apksim:<instance>'`, which uses the Android CLI's `apksim`; the app then runs as you with no sandbox. Its API can change in any release, so pin an exact version. See [the package README](https://github.com/e2e-inc/e2e/tree/main/packages/mobile-experimental#readme).
