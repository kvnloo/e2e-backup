---
'@e2e-dev/mobile-experimental': patch
'@e2e-dev/mobile-experimental-darwin-arm64': patch
'@e2e-dev/mobile-experimental-darwin-x64': patch
'@e2e-dev/mobile-experimental-linux-x64-gnu': patch
'@e2e-dev/mobile-experimental-win32-x64': patch
---

Add `@e2e-dev/mobile-experimental`, an experimental iOS and Android engine that drives devices through a native driver in the test process, with no daemon.

```ts
import { mobile } from '@e2e-dev/mobile-experimental';

targets: [{ name: 'iphone', engine: mobile({ platform: 'ios', app: { bundleId: 'com.apple.Preferences' } }) }];
```

It takes the same options as `@e2e-dev/mobile` for local devices, on macOS, Linux x64 (glibc), and Windows x64. Its API can change in any release, so pin an exact version. See [the package README](https://github.com/e2e-inc/e2e/tree/main/packages/mobile-experimental#readme).
