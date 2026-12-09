---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/bidi': patch
'@e2e-dev/mobile': minor
'@e2e-dev/electron': minor
'@e2e-dev/desktop': minor
---

**Breaking:** On web and bidi, `browser.locator()` and `browser.frameLocator()` move to the screen: `screen.locator()` and `screen.frameLocator()`, on the test's `screen` and on every tab's screen. What an engine adds to a test now lives on `context`: read it as `context.browser`, `context.device`, `context.desktop`, and `context.electron`. The `browser`, `device`, `desktop`, and `electron` fixtures still work as deprecated aliases of the same objects.

```ts
// Before
test('exports a report', async ({ app, screen, browser }) => {
  await app.open('/reports');
  await browser.locator('#export').tap();
  await browser.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
});

// After
test('exports a report', async ({ app, screen, context: { browser } }) => {
  await app.open('/reports');
  await screen.locator('#export').tap();
  await browser.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
});
```

A `launch()` session from `@e2e-dev/core` follows: `session.context.desktop`, with `session.desktop` kept as a deprecated alias. `run_code` in `e2e mcp` gets `context` beside the aliases, and the test lines it records use `context.browser`.

A fixture name that no built-in or `test.extend()` fixture has is now checked when the test's attempt starts, not at collection: only the engine knows what it adds. A typo still fails the test before any fixture is set up. A member only another target's engine adds, such as `device` on a web target, fails with `UNSUPPORTED_CAPABILITY` instead of reading `undefined`; read `context.device`, which is `undefined` there.

More changes for tests and configs:

- `basicAuth` moves from `web({ basicAuth })` to the target's app: `app: { url, basicAuth: { username, password } }`. `web({ basicAuth })` fails with `INVALID_CONFIG` and says where it went. A plain string password is now registered as a secret and redacted. `app.basicAuth.password` is the only place a `secrets.get()` handle is accepted. `bidi()` refuses `app.basicAuth`.
- `app`, `screen`, and `context` are test fixtures on every engine. On mobile, `beforeAll`, `afterAll`, and worker fixtures no longer get `device`, `app`, or `screen`: move that setup to `beforeEach` or to a test fixture. A fixture that installs the build once per device keys on `context.device.unstable_raw.deviceId`.
- `browser.waitForDownload()`, `browser.waitForDownloads()`, and `electron.waitForDownload()` return the saved file itself: `path` is now its absolute path, the same as `absolutePath`, instead of a path relative to the attempt's artifacts. The report still keeps a copy as a `download` artifact.
- Recordings key on the engine contract version, so every recording made before this release misses the cache once: a run records it again, and under `cache.strict` or `--strict-cache` the step fails with `REPLAY_STALE` until a read-write run re-records it. Commit the new entries and delete the old ones.
- `SessionState.export()` writes `session-state-2` documents, whose state no longer names a format and version. `SessionState.import()` refuses a `session-state-1` document with `SESSION_INVALID`; save the state again and export it. It checks the document's authentication before its expiry, so an edited `expiresAt` is `SESSION_INVALID`, not `SESSION_EXPIRED`. The `session-1` files a run keeps for its setup tests' saved sessions changed the same way (the state holds storage bytes and no format or version); they live only for one run, so there is nothing to migrate. An Electron target's app identity is its declared `appPath` with `/` separators, and a packaged app named by `executablePath` alone has none unless `app.identity` names it; a mobile target's `appPath` identity uses `/` on every OS. Saved sessions and recordings keyed on those identities miss once.
- Downloads land in the attempt's `downloads/` folder as `NNN.ext`, numbered past the highest already there, so the tests of a serial group never write over each other's. Only common extensions are kept (`.csv`, `.pdf`, `.json`, and so on); any other download is saved with none. The file `waitForDownload` returns is the test's own: it keeps the original bytes and is deleted when the test's context closes, while the report's copy is redacted.
- On mobile, a run claims a device by its device id (else its name), not by agent-device session, so two runs that name one device by two sessions no longer share it. A held device's error names the run's PID and the lock file. A lock whose process died, or whose PID now belongs to another process, is reclaimed.
- `context.create()` works on mobile: the new context runs on another free device of the target's pool, and fails with `UNSUPPORTED_CAPABILITY` when none is free or the pool is leased.
- `e2e run --device` sets `E2E_DEVICE`, which every `mobile()` target reads in place of its `device` option. You can set `E2E_DEVICE` yourself. `--device` no longer fails with `TARGET_REQUIRED` or `UNSUPPORTED_CAPABILITY`. A `context.create()` context takes another free device of the target's pool, not the one `E2E_DEVICE` names.
- An `app.linkBase` beside an `app.url` fails with `INVALID_CONFIG`: with an app URL, `app.open(path)` opens the path against it.
- `desktop({ attach: true })` works in a test run too, not only in an `e2e mcp` session. It is still macOS only.
- `launch()` from `@e2e-dev/core` and `openHost()` from `e2e/runner` take `onEvent` (what the app did on its own: console lines, page errors, network outcomes, system logs, navigations) and `onError` (a failure on a path no call awaited, such as a throwing route handler) beside `onNotice`. Their `env` option is now the environment the config and its secrets resolve against; an engine reads `process.env` itself.

For engine authors, the engine contract is now `spiVersion: 2`, a clean break with no `spiVersion: 1` support:

- The lifecycle is `prepare` (once per run, returns `workers: WorkerData[]` for at most `maxWorkers` and an optional `dispose`), `start` (once per worker or host, gets its own `worker` entry and returns an `EngineWorker`), and `worker.open()` (one handle per test context, called again for `context.create()`), each torn down with `dispose({ signal, timeoutMs?, reuseSignal? })`. `timeoutMs` is the cleanup budget left when the dispose starts. `reuseSignal` is an `AbortSignal`: while it is not aborted, keep the lease for the replacement worker; it aborts when the run revokes the permission, so watch it until the dispose settles. `init`, `startAttempt`, `settleAttempt`, `endAttempt`, `finish`, `sibling`, `isolation`, `workers`, and the `env` hand-off are gone.
- Every operation takes the handle first and an `EngineCall` (was `OperationContext`) last. `open()` gets `onEvent`, `onError`, `traced`, and the resolved `basicAuth`; `prepare`, `start`, and `doctor` get `onNotice`. `flush(handle, call)` waits for background handlers before the verdict, and `info(handle, call)` describes what the handle runs on.
- `session` is flattened onto the engine: `navigate({ url })`, `back`, `resize`, `restart`, `reset`. Capability groups are `keyboard.{type, press, dismiss}`, `screens.{list, focus, close, open}` with `EngineScreen.focused`, `storage.{get, set}` with `EngineStorageData` (was `state.capture` and `state.restore`), and `artifacts.screenshot`, which returns PNG bytes.
- `validate(app, { fileApp })` replaces `validateApp` and may return an `appIdentity`. Core now accepts a `file:` app for any engine, and an engine that can't read the runner's disk refuses it there; `fileApps` is gone. `secrets`, `resolveSecret`, `tapModifiers` (now `actions.modifiers`), `pointerActions` as a list (now `{ kinds }`), `viewportIntersection` (now `measureViewportIntersection`), `fullPageScreenshots`, `selectsDevice`, `grantsAllPermissions`, and `launchArgumentValues` are gone.
- `extend(handle, step, screen)` replaces `fixtures` and `members`: it returns `context` and `screen` members and `agentTools`, builds recorded steps with `step` (whose `extraTime` adds what one call needs past the step budget, such as typing delays), and locators on the focused screen over `screen`. Core also gives each `context` member to tests as a fixture of its name, and a member named after a core fixture is `INVALID_CONFIG`. `expectable`, `customLocator`, and `scopeScreen` from `@e2e-dev/core/engine` build matchers and locators. A `LocatorExpression` takes an open `{ kind: 'custom', type, value, source?, scope? }` node in place of `selector` and `frame`.
- The harness calls an engine in its own process directly. The engine protocol carries contract 2 for an engine in another process, with `prepare`, `start`, and `open` results as opaque ids and bytes as padded base64; `artifacts/screenshot` answers `{ data, mediaType: 'image/png' }`. `extend` doesn't cross it. `loopbackTransport` remains for testing an engine server. When a client disconnects without `shutdown`, `serveEngine` aborts its signals and disposes every handle, worker, and `prepare` result still open within 30 seconds before it resolves; a dispose the client already started keeps its signal until then, and what an open still running returns later is disposed under 30 seconds of its own. `prepare` worker entries must be JSON values, in `launch()` as in `e2e run`.
