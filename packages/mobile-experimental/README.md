# @e2e-dev/mobile-experimental

An experimental mobile engine for [`e2e`](https://www.npmjs.com/package/e2e).
It drives iOS simulators, iPhones and iPads, Android emulators, and Android
phones through a Rust driver loaded into the test process, with no daemon.

It has the same API as [`@e2e-dev/mobile`](https://www.npmjs.com/package/@e2e-dev/mobile),
so a test written against `screen`, `expect`, `app`, `agent`, and `context`
runs on either one.

> [!WARNING]
> **This package is experimental.** Its API and behavior can change in any
> release, including a patch. Use `@e2e-dev/mobile` for production suites, and
> pin this package to an exact version.

## Set up

```bash
npm install --save-dev --save-exact e2e @e2e-dev/mobile-experimental
```

npm installs the native driver for your machine with it. There are builds for
macOS (arm64 and x64), Linux x64 with glibc, and Windows x64. No Rust
toolchain is needed.

- **iOS** needs a Mac with Xcode, and a simulator runtime or a paired iPhone
  or iPad. On Linux and Windows, an iOS target needs a device provider.
- **Android** needs the Android SDK, on any of the three systems. [apksim](#android-apps-without-an-emulator-apksim)
  needs the Android CLI instead.

Pick the engine in the config:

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

### iPhones and iPads

A physical iPhone or iPad runs signed code only, so the engine signs its runner
with your Apple Development certificate. There is nothing to add to
`e2e.config.ts`: the engine finds the team in your keychain. If you have
certificates of several teams, it takes the one whose provisioning profile fits
the phone best, and otherwise the one with the newest certificate.

Without a certificate, sign in under Accounts in Xcode's settings and create one
under Manage Certificates.

These environment variables override what the engine finds. Simulators ignore
them.

| Variable | What it does |
| --- | --- |
| `E2E_IOS_TEAM_ID` | The team that signs: 10 capital letters and digits, under Membership details at developer.apple.com/account |
| `E2E_IOS_BUNDLE_PREFIX` | Start of the runner's bundle ids. Default: `dev.e2e.` and the team id in lowercase |
| `E2E_IOS_ALLOW_PROVISIONING_UPDATES` | `1` or `true` lets Xcode register the phone and create provisioning profiles in the team's account. Off by default |

### Typing on a simulator during a run

A session disconnects the simulator's hardware keyboard. To type in that
simulator yourself afterwards, turn on I/O > Keyboard > Connect Hardware
Keyboard in the Simulator menu.

iOS 26 and earlier ignore Shift without that keyboard. A fill needs Shift for
capitals, for symbols such as `@`, and to replace what a field holds. The engine
attaches the keyboard for such a fill, so the software keyboard leaves and comes
back, which takes about a second. If the app moves the focus meanwhile, the fill
fails and types nothing.

### Settings a session leaves on a simulator

A session turns on two accessibility settings, `ApplicationAccessibilityEnabled`
and `AutomationEnabled` in `com.apple.Accessibility`, and leaves them on. Xcode's
own UI tests set the second one too. Without it, the switches in Apple's Settings
have no name and no state. An app that was open before picks it up when it starts
again.

### Swipes on a simulator

A swipe of 800 ms, the default for scrolling, takes 400 ms on a simulator. It
ends just as slowly, so the content stops where it would have. This is timing
only and changes no setting.

### Android apps without an emulator (apksim)

`apksim`, part of Google's [Android CLI](https://developer.android.com/tools/agents/android-cli),
runs an APK as a process on macOS or Linux. Name an instance to use it:

```ts
mobile({
  platform: 'android',
  device: 'apksim:demo',
  app: { bundleId: 'com.example.app', appPath: './app-debug.apk' },
});
```

Download it once with `ANDROID_CLI_APKSIM=1 android apksim -- instances`. The
first install creates the instance, and each instance has its own apps and runs
one at a time.

> [!WARNING]
> The app runs as you, with no sandbox: it can read and write your files. Run
> only APKs you trust. The engine never picks an instance by itself, so set
> `device`, `E2E_DEVICE`, or `--device`.

The app does not inherit the runner's environment, so API keys and CI tokens
there are not passed to it. It gets `HOME`, `PATH`, the user, temp, and locale
variables, `JAVA_HOME`, the Android SDK paths, and names that start with `XDG_`
or `DROIDSIM_`.

What to expect:

- Jetpack Compose and classic views work, with test tags and resource ids.
  React Native has no `testID` here and can crash as it starts. A WebView shows
  up as one element with nothing in it.
- A field's text is held back, as a password's is, until the field had the
  focus. apksim does not say which fields are passwords before that.
- `sensitive` input is refused with `UNSUPPORTED_CAPABILITY`. If an app crashes,
  apksim writes the text that was typed to
  `~/.apksim/run/<instance>/last_crash.txt`, and
  [SECURITY.md](https://github.com/e2e-inc/e2e/blob/main/SECURITY.md) keeps
  secrets out of logs. Use an Android emulator for passwords and other secrets.
- A fill into a password field counts as sensitive too, and so does one into a
  field whose text is still held back. If that field is no password, tap it,
  then retry until the driver knows its type:
  `await expect(() => field.fill('Ada')).toPass()`.
- An instance directory that other users can write in is refused. Run
  `chmod go-w` on it.
- The session ends the app it started when it closes.
- There is no home screen, lock, biometrics, clipboard, Wi-Fi or airplane mode,
  locale, video, or saved app state. Every permission is granted, and none can
  be denied.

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
| `@e2e-dev/mobile-experimental/tools` | `mobileTools()`, `tvTools()`, `foldTools()`, and `unstable_deviceSession()` for agents |
| `@e2e-dev/mobile-experimental/webdriver` | `createWebDriverSession()` and `deleteWebDriverSession()` for Appium servers |
| `@e2e-dev/mobile-experimental/provider` | Helpers and driver types for a provider's `connect()` |

## Building the driver

In a checkout of this repository, `cargo` builds the driver
(`crates/e2e-mobile-napi`) for your machine into this package's directory, and
the engine loads it from there. It needs [rustup](https://rustup.rs), and on
Windows the MSVC build tools:

```bash
pnpm install
pnpm build
pnpm --filter @e2e-dev/mobile-experimental run build:native
```

## License

Apache-2.0

The driver has code of others, whose licenses are in the platform packages'
`THIRD_PARTY_LICENSES.md`. This software is based in part on the work of the
Independent JPEG Group.
