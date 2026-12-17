---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/mobile': minor
'@e2e-dev/electron': minor
'@e2e-dev/desktop': minor
---

**Breaking:** Move engine members flat onto `context`, move `locator()`/`frameLocator()` onto `screen`, move `basicAuth` into `web({ app })`, and ship engine contract 2.

Engine methods now live directly on `context` (`context.cookies()`, `context.setLocale()`, `context.waitForDownload()`), with `context.platform` narrowing types across multi-engine configs and `context.metadata` exposing runtime details. The runner and MCP `run_code` no longer inject `browser`, `device`, `electron` or `desktop`. User fixtures defined through `test.extend()` can still use those names.

#### Migration for tests and configs

```ts
// Before
test('exports a report', async ({ app, screen, browser }) => {
  await app.open('/reports');
  await browser.locator('#export').tap();
  await browser.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
});

// After
test('exports a report', async ({ screen, context }) => {
  await screen.navigate('/reports');
  await screen.locator('#export').tap();
  await context.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
});
```

```ts
// Before: @e2e-dev/core launch()
await launch(web(), { app: { url: 'http://localhost:3000' }, onNotice: (message) => console.log(message) });

// After
await launch(web({ app: { url: 'http://localhost:3000' } }), {
  onEvent: (event) => {
    if (event.type === 'notice') console.log(event.message);
  },
});
```

- **`app.basicAuth`**: move `web({ basicAuth })` to `web({ app: { url, basicAuth: { username, password } } })` (`WebBasicAuth` is removed, and the password is redacted automatically).
- **Test-scoped fixtures**: `screen` and `context` are test-scoped on every engine (move mobile `beforeAll`/`afterAll`/worker setup to `beforeEach` or test fixtures keyed on `context.metadata.deviceId`).
- **Downloads and sessions**: `waitForDownload()` returns an absolute `path` (unredacted test copy, cleaned on context close). Recordings and saved sessions keyed on app identities miss once, so `--strict-cache` fails until you run once without it and commit the cache.
- **Report steps and errors**: step names move to `context.*` (`context.setLocale`, etc.), an open is `app.open`, and a navigation is `screen.navigate`. `UNSUPPORTED_ARTIFACT` is removed in favor of `UNSUPPORTED_CAPABILITY`.
- **Additional capabilities**: the `launch` fixture works on mobile pools, `desktop({ attach: true })` works in test runs, `e2e run --device` sets `E2E_DEVICE`, `mobile()` exposes the agent `navigate` tool, standalone launches and MCP sessions can share an engine definition, `MobileMetadata`/`DesktopMetadata` drop redundant `platform` and type args, and `launch()` infers its types from the engine (`EngineContextOf`, `EngineOverridesOf`).

#### Migration for engine authors (engine contract 2)

Clean break from contract 1. See [Writing an engine](https://e2e.com/docs/writing-an-engine) and [Engine reference](https://e2e.com/docs/reference/engine):

- Move the old `prepare()` allocation hook to `provision()`. Engines that still declare `prepare()` are rejected before allocation.
- Call `start()` once per runtime and `runtime.launch({ overrides })` once per isolated context. Close each handle, then the runtime, with `dispose()`. Engines that need shared installation or allocation can implement `provision({ demand })` and return a `limit` or reserved `resources`. This removes `spiVersion`, `capabilities`, `init`, `startAttempt`, `settleAttempt`, `endAttempt`, `finish`, and the out-of-process engine protocol (`connectEngine`, `serveEngine`, transports, `engine-manifest-v1`).
- Return device IDs in `reservedResources` from `provision()`. Call `getReservedResources(signal)` from `start()` whenever the runtime needs another device. A launch on another target gets its own runtime and passes `overrides` to `provision()`.
- Return plain objects for context, app, and screen extensions. Set `domClasses: true` on the handle if locators read DOM class attributes, to enable `expect(locator).toHaveClass()`.
- **App identity**: set `appIdentity` to a stable, non-secret app name and `appFingerprint` to a lowercase SHA-256 of non-secret settings (use `canonicalDigest` and `portableAppPath`, which takes an optional `projectRoot` to make paths inside the project relative). `start()` receives the declared `identity`, if any. Implement `reportAppFingerprint({ projectRoot, services })` when shards of one app would have different fingerprints (`isLoopbackHost` is exported for loopback checks). Return engine credentials from `redactions()`.
- **Services**: name a runner service in `service` and read its value in `start({ services })`. `defineEngine` preserves a literal `service` name, and extending `EngineService<Name, Value>` types the `services` argument for standalone `launch()` and `prepare()`.
- **`mayWithhold`**: a handle whose `observe` never withholds a screen can set `mayWithhold: false` to skip extra checks around automated locator reads. It defaults to `true`, and a `file:` app always checks.
- **Handle operations and extensions**: operations live on `EngineSessionHandle` with `EngineCall` last (`keyboard.*`, `screens.*`, `storage.*`, `artifacts.*`). `extend(step, screen)` replaces `fixtures` and `members`. `navigate({ url })` passes raw URLs (use `resolveNavigationUrl` with the app's URL). Binary payloads (`screenshot`, `VideoSegment`, `storage`, `download`) use `Blob`, and progress or unawaited errors use `onEvent`.
