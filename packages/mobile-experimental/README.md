# @e2e-dev/mobile-experimental

An experimental mobile engine for [`e2e`](https://www.npmjs.com/package/e2e).
It drives iOS simulators, iPhones and iPads, Android emulators, and Android
phones through a Rust driver loaded into the test process, with no daemon.

It implements the same `@e2e-dev/core/engine` contract as
[`@e2e-dev/mobile`](https://www.npmjs.com/package/@e2e-dev/mobile), so a test
written against `screen`, `expect`, `app`, `agent`, and `context` runs on
either one.

> [!WARNING]
> **This package is experimental.** Its API and behavior can change in any
> release, including a patch. Use `@e2e-dev/mobile` for production suites, and
> pin this package to an exact version.

## Set up

The engine needs Xcode with a simulator runtime for iOS, and the Android SDK
for Android. The native driver has builds for macOS (arm64 and x64), Linux
x64 with glibc, and Windows x64. In a checkout of this repository, build it for your machine with
[rustup](https://rustup.rs) installed:

```bash
pnpm install
pnpm build
pnpm --filter @e2e-dev/mobile-experimental run build:native
```

Then pick the engine in the config:

```ts title="e2e.config.ts"
import type { E2EConfig } from 'e2e';
import { mobile } from '@e2e-dev/mobile-experimental';

export default {
  targets: [
    { name: 'iphone', engine: mobile({ platform: 'ios', app: { bundleId: 'com.apple.Preferences' } }) },
    { name: 'pixel', engine: mobile({ platform: 'android', app: { bundleId: 'com.android.settings' } }) },
  ],
} satisfies E2EConfig;
```

`npx e2e doctor` checks the setup before a run.

## Move from `@e2e-dev/mobile`

Change the import. `mobile()` takes the same options for local devices, and
the [mobile reference](https://e2e.com/docs/reference/mobile) covers them.
These parts differ:

- `context.unstable_raw` and `unstable_deviceSession()` hold a `driver` in
  place of `client`. Its operations answer `{ ok: true, value }` or
  `{ ok: false, error }`.
- A `DeviceProvider` lease names a `transport`: `adb`, `ios-xctest`,
  `webdriver`, or `custom`, which the provider opens in its own `connect()`.
  Providers written for `@e2e-dev/mobile` do not work with this engine.
- There is no `/lease` entry.

## Entry points

| Import | What it has |
| --- | --- |
| `@e2e-dev/mobile-experimental` | `mobile()`, its types, and `test` with typed device methods on `context` |
| `@e2e-dev/mobile-experimental/engine` | `mobile()` and its types without the test runner, for `@e2e-dev/core` programs |
| `@e2e-dev/mobile-experimental/tools` | `mobileTools()` and `unstable_deviceSession()` for agents |
| `@e2e-dev/mobile-experimental/webdriver` | `createWebDriverSession()` and `deleteWebDriverSession()` for Appium servers |
| `@e2e-dev/mobile-experimental/provider` | Helpers and driver types for a provider's `connect()` |

## License

Apache-2.0
