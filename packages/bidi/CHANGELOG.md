# @e2e-dev/bidi

## 0.0.1

### Patch Changes

- [#2681](https://github.com/e2e-inc/e2e/pull/2681) [`64b5902`](https://github.com/e2e-inc/e2e/commit/64b590249c880266d8784273120182be5cccc951) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `browser.cookies()` on a `bidi()` target no longer reports `sameSite: 'None'` for a cookie set with no SameSite. On Chromium it reads `'Lax'`, as on `@e2e-dev/web`; on Firefox the field is left out, so `browser.setCookies(await browser.cookies())` no longer fails there.

- [#2680](https://github.com/e2e-inc/e2e/pull/2680) [`cb99963`](https://github.com/e2e-inc/e2e/commit/cb99963f5ee2edfd5e302307152a833ed8b40b53) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `dragTo` and `swipeTo` on a `bidi()` target now drag with the pointer when the app cancels `dragstart`, as a list sorted by pointer does. Before, the action resolved after moving the pointer without pressing it, so the app saw no drag.

- [#2652](https://github.com/e2e-inc/e2e/pull/2652) [`94f688b`](https://github.com/e2e-inc/e2e/commit/94f688b6c7688e25989bb137d1233f2ab3426e42) Thanks [@kdy1](https://github.com/kdy1)! - New package: `@e2e-dev/bidi`, an experimental browser engine that drives Chromium or Firefox over the W3C WebDriver BiDi protocol. `engine: bidi()` (Chromium) or `engine: bidi({ browser: 'firefox' })` launches a pinned Chrome for Testing (its headless shell for a headless run) or Firefox build it downloads and checks against its SHA-256 (or `executablePath`), runs the chromium-bidi mapper in a child process for Chromium, and gives each attempt its own user context. It reads pages with its own in-page reader, so the `screen` locators and actions, frames, `agent` steps, and masked screenshots work as on `@e2e-dev/web`, and its `browser` fixture is a subset of web's with the same names: navigation, `locator`, `frameLocator`, `evaluate`, keyboard and mouse, cookies, `setViewport`, tabs, `onDialog`, and `expect(browser)`. Saved sessions keep cookies and `localStorage`. Routes, the clock, video, downloads, permissions, and providers are not supported yet. It imports only the public engine contract and no automation library.

- [#2834](https://github.com/e2e-inc/e2e/pull/2834) [`aa50b7f`](https://github.com/e2e-inc/e2e/commit/aa50b7ffc7b4a608771acbb23299f089dc67fa6c) Thanks [@kdy1](https://github.com/kdy1)! - The BiDi engine sends its page library to each document once, not with every page call: a locate, an action, or an assertion poll no longer makes the browser compile 150 KB of script, so page calls are faster and use less CPU. The engine reaches the library through a protocol handle that page scripts cannot reach, and sends it again after a navigation.

- [#2840](https://github.com/e2e-inc/e2e/pull/2840) [`ac06727`](https://github.com/e2e-inc/e2e/commit/ac06727631edca98184bd40e3add49a4cd73b76e) Thanks [@okwasniewski](https://github.com/okwasniewski)! - With two modal dialogs open on a `bidi()` target, the agent's observation lists only the one shown last, as on `@e2e-dev/web`. Before, when focus was outside both dialogs, it listed the page as if no modal was open, buttons behind the dialogs included.

- [#2682](https://github.com/e2e-inc/e2e/pull/2682) [`8cec56d`](https://github.com/e2e-inc/e2e/commit/8cec56d3c341c9e7c2323606caa35cea537de9c1) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An agent's `typeText` with `replace` on a `bidi()` target now clears a field inside an iframe before it types. Before, the new text was added after the old.

- [#2683](https://github.com/e2e-inc/e2e/pull/2683) [`08f1edb`](https://github.com/e2e-inc/e2e/commit/08f1edbb8fecdaefc30e8f487d0969e7fa0743e5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A step that timed out no longer sends one more input to the app. The timeout and the check before each input read different clocks, so the next input could get through.

- [#2689](https://github.com/e2e-inc/e2e/pull/2689) [`9f760ec`](https://github.com/e2e-inc/e2e/commit/9f760ece90a135543056889a4f86aa10f5d55a93) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `screen` and `app` now stay on the first screen for the whole test: the first tab on the web, the first window on Electron and the desktop. They used to follow the active tab or window. A test that opens a popup or a second window with `browser.waitForPopup()`, `tab.activate()`, `electron.waitForWindow()`, `window.activate()`, `desktop.waitForWindow()`, or an `agent.act` that opens or switches to one, and then reads it through `screen`, `app.screenshot()`, or `expect(screen).toHaveScreenshot()`, still compiles. It now reads the first screen. The same holds for `session.screen` of a `launch()` session. A locator or assertion on `screen` that finds nothing while another tab or window is active fails with a hint that points at `context.waitForScreen()` and `context.screens()`. Take the new screen from the new `context` fixture:
  
  ```ts
  // Before: `screen` followed the popup.
  test('pays in the popup', async ({ app, screen, browser }) => {
    await app.open('/cart');
    await browser.waitForPopup(() => screen.getByRole('button', 'Pay').tap());
    await screen.getByRole('button', 'Confirm').tap();
  });
  
  // After: the popup is a screen of its own.
  test('pays in the popup', async ({ app, screen, context }) => {
    await app.open('/cart');
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
    await popup.getByRole('button', 'Confirm').tap();
  });
  ```
  
  `context.waitForScreen()` does not make the new screen active. The agent and the engine fixtures (`browser`, `electron`, `desktop`) still act on the active tab or window, so call `popup.activate()` before an `agent.act` that works in the popup.
  
  Three more things to change:
  
  - A test that opens a window in `beforeEach` and then uses `screen` needs that window's screen: `const [settings] = await context.screens({ title: 'Settings' })`.
  - On the desktop, `screen` no longer reads a dialog that opens in a window of its own. Pick it from `context.screens()`.
  - `context` is now a built-in fixture name. Rename a `test.extend()` fixture called `context`: TypeScript reports its type as `never`. It is reserved for engines too: `defineEngine` fails for an engine that contributes a `context` fixture.
  
  The `context` fixture is one isolated client of the app, holding its `name`, `target`, `app`, `screen`, and `agent`. A test's `app`, `screen`, and `agent` are the ones of its `context`.
  
  A screen is a tab on the web, a window on Electron and the desktop, and the app on a phone. On web, bidi, Electron, and desktop targets, `context.screens({ title })` lists the open screens and `context.waitForScreen(() => trigger)` returns the one a step opens. Each screen has the whole `screen` API plus `title()`, `isClosed()`, `activate()`, and `close()`, and is driven in the background without becoming the active one. Web and bidi add `context.newScreen()` and `url()`, `goto()`, `locator()`, and `evaluate()` on each screen. Electron adds `url()`, `locator()`, and `evaluate()`.
  
  `screen.keyboard.type()` and `screen.keyboard.press()` send keys to whatever has focus on that screen, on every engine. On the desktop the window comes to the front first, since the OS sends keys to the front window. On mobile, `screen.keyboard.dismiss()` hides the on-screen keyboard.
  
  `context.create({ name, session })` adds a second user to a test on web, bidi, Electron, and mobile targets, with its own `app`, `screen`, and `agent`. On the web engine it is a second browser context in the test's own browser, so no second browser starts and a browser provider in `'worker'` scope leases none; one in `'attempt'` scope leases a fresh browser for it. On bidi it is a second user context in the test's browser, on Electron a second app process, and on mobile another free device of the target's pool. The report lists its steps, video, and agent recordings under `name`. It closes with the test, or earlier with `close()`. `session` names a saved session, which the test lists in the new `sessions` test option so that its setup test runs first. Electron saves no sessions. A context's name is 1 to 64 letters, digits, `_`, `.`, or `-`, compared without case, so `Reviewer` and `reviewer` are one name. `default`, `video`, and `launch-<n>` are refused. An unnamed `toHaveScreenshot()` on a made context is named after the test's title and the context's name. `sessions`, like `session`, is refused on a member of a serial group. On desktop targets `context.create()` is a type error when `test` comes from the engine's package. It fails with `UNSUPPORTED_CAPABILITY` there, on a web target on `connect.reconnectEndpoint`, and on mobile when no other device of the pool is free or the pool is leased.
  
  On the web, `browser.waitForResponse()`, `browser.waitForRequest()`, and `browser.waitForDownload()` now hear every tab of the browser instead of the active one. They hear page requests only, not a service worker's own fetches. On bidi, a navigation with no open tab now opens a fresh tab instead of failing with `INVALID_STATE` ("no tab is open").
  
  For engine authors: `screens: { list, focus, close, open? }` declares the `screens` capability, and each call then names its screen in `EngineCall.screenId`: an id `list` returned, or `FIRST_SCREEN`. `extend()` adds members to `context` and to each `screen`, and `context.create()` opens a second handle on the same worker. See the engine contract 2 entry. `@e2e-dev/web`, `@e2e-dev/bidi`, `@e2e-dev/electron`, and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.27.0 or later.
  
  A test filter's candidate now lists `setupFiles`: the setup test files of the test's `session` and of each of its `sessions`. `setupFile` still names the one of `session`.
  
  On bidi, a call that names no screen no longer resolves a node id from a background tab: it fails with a retryable `NODE_STALE`, as on the web engine.
  
  `context.waitForScreen({ title, url })` waits for a screen the app opens on its own, `context.screens()` takes `url` too, every tab and window screen has `isActive()`, and an Electron screen has `reload()`.
  
  Deprecated, in favor of the screens of `context`, and removed no earlier than June 7, 2027: `browser.tabs()`, `browser.waitForPopup()`, `browser.newTab()`, and `BrowserTab` on web and bidi; `electron.windows()`, `electron.activeWindow()`, `electron.waitForWindow()`, `electron.window()`, and `ElectronWindow`; `desktop.windows()`, `desktop.waitForWindow()`, `desktop.window()`, and `DesktopWindow`; `WindowMatcher`.

- [#2719](https://github.com/e2e-inc/e2e/pull/2719) [`137e3a6`](https://github.com/e2e-inc/e2e/commit/137e3a6c042971a4306f9c14c0116118a4602064) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `@e2e-dev/electron` reads a window with the in-page reader `web()` and `bidi()` use, so an Electron window has the roles, names, and values a web page has, except inside iframes, which Electron still does not enter. To read, the engine runs its scripts in the page's own world, beside the app's.
  
  Observations and locators can change for an existing test, and a recording made before this change can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`.
  
  - Roles and names follow the web engines' rules where Chromium's accessibility tree named a node differently.
  - A locator finds content behind a modal dialog or under `inert`; acting on it is still refused.
  - A text query answers with the element that holds the text, not the control around it, and no longer matches text that sits beside other elements with no element of its own.
  - A role set through `ElementInternals` is not read.
  - A control in a declarative closed shadow root (`<template shadowrootmode="closed">`) is not read, as on `web()`.
  - `electron.locator()` also searches a closed shadow root a script attached.
  - Matches come in document order, also for an element `aria-owns` names; a shadow host's own children come before its shadow tree, for a CSS selector as for a role query.
  - A `display: none` checkbox or radio is hidden, also when its label draws it; one with no size that a visible label draws still reads as shown.
  - A locator fails, rather than answer from a partial read, in a window with more than 50,000 elements.
  - An observation lists up to 3,000 nodes, down from 5,000.
  - A page script that replaces a built-in the reader calls, such as `Element.prototype.matches`, can make a password field read as a plain one, value included, as on `web()`.
  
  On every web engine, the level a node reads follows Playwright's role selector: a heading tag's level wins over its `aria-level` (`<h2 aria-level="3">` is level 2), a list item, row, or tree item has the level its `aria-level` states, and a `role="heading"` element with no `aria-level` has no level. The observation shows it, and on `bidi()` and `electron()` a role query's `level` matches it.
  
  On `bidi()`:
  
  - A role query no longer matches a control under `aria-hidden`.
  - A role query finds a checkbox or radio that has no box and is drawn by its label, which the observation already listed.
  - A CSS selector or test id finds an element the observation never lists, such as `<title>`, `<meta>`, or `<col>`.
  
  On every web engine, a control a slot draws under an `aria-hidden` or hidden element of the shadow tree is no longer listed, and a form control named `children` no longer hides the rest of its form.
  
  `@e2e-dev/electron` and `@e2e-dev/bidi` now need `@e2e-dev/core` 0.27.0 or later.
  
  `resolveExpression` in `@e2e-dev/core/engine` takes an `offTree` option: the nodes a role query leaves out though they render.

- [#2830](https://github.com/e2e-inc/e2e/pull/2830) [`ec08886`](https://github.com/e2e-inc/e2e/commit/ec0888675d127e7abbfef102444e07d4d705a410) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** What an engine adds to a test now sits flat on `context`: `context.cookies()`, `context.setLocale()`, `context.waitForDownload()`, `context.closeApp()`. Tabs and windows are screens: `context.screens()`, `context.waitForScreen()`, and `context.newScreen()`. `context.platform` names the target's platform and narrows the type of `context` when a project has targets on several engines. `context.metadata` holds facts about what the context runs on, such as `{ browser, version }` on the web, `{ deviceId, deviceName, session }` on mobile, or `{ driverVersion }` on the desktop. On web and bidi, `browser.locator()` and `browser.frameLocator()` move to the screen: `screen.locator()` and `screen.frameLocator()`, on the test's `screen` and on every tab's screen.
  
  ```ts
  // Before
  test('exports a report', async ({ app, screen, browser }) => {
    await app.open('/reports');
    await browser.locator('#export').tap();
    await browser.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
  });
  
  // After
  test('exports a report', async ({ app, screen, context }) => {
    await app.open('/reports');
    await screen.locator('#export').tap();
    await context.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
  });
  ```
  
  The `browser`, `device`, `electron`, and `desktop` fixtures still work as deprecated aliases, typed on their engine's targets and `undefined` on the others, such as `device` on a web target. A fixture name that is no built-in, alias, or `test.extend()` fixture, such as a typo, still fails at collection. The members deprecated before this release stay on the aliases only and are not on `context`: `browser.tabs()`, `browser.newTab()`, and `browser.waitForPopup()` on web and bidi, `electron.windows()`, `electron.window()`, `electron.waitForWindow()`, and `electron.activeWindow()`, and `desktop.windows()`, `desktop.window()`, and `desktop.waitForWindow()`. A `launch()` session from `@e2e-dev/core` follows: `session.context.screens()`, with `session.desktop` and the other aliases deprecated. `run_code` in `e2e mcp` keeps the aliases in scope, and the test lines it records call `context.<method>()`.
  
  More changes for tests and configs:
  
  - `basicAuth` moves from `web({ basicAuth })` to the target's app: `app: { url, basicAuth: { username, password } }`. `web({ basicAuth })` fails with `INVALID_CONFIG` and says where it went, and the `WebBasicAuth` type is gone: use `EngineBasicAuth` from `e2e`. A plain string password is now registered as the secret `<target>.basicAuth.password` and redacted, so it must be at least 6 characters, and a secret of the config already named that is `INVALID_CONFIG`. `app.basicAuth.password` is the only place a `secrets.get()` handle is accepted. `bidi()` refuses `app.basicAuth`. `web({ credentialOrigins })` requires `web({ headers })` or `app.basicAuth`, since it lists more origins that receive them.
  - Step names in reports and traces follow the members: `context.goto`, `context.setLocale`, `context.launch`, `context.closeApp`, where they were `browser.*`, `device.*`, `electron.*`, and `desktop.*`. A member called through a deprecated alias is recorded under the same `context.*` name. Members of a screen keep `screen.*`.
  - On Electron, `locator()` is on the screen only: `screen.locator()` in place of `context.locator()`. The deprecated `electron.locator()` still works. Mobile keeps `context.locator()`, since a mobile screen has no `locator()`.
  - `context.metadata` no longer repeats the platform: `MobileMetadata` is `{ deviceId, deviceName, session }` and `DesktopMetadata` is `{ driverVersion }`. Read `context.platform`. `MobileMetadata` and `DesktopMetadata` take no type argument.
  - `launch()` from `@e2e-dev/core` infers its types from the engine: it returns `Host<EngineContextOf<Engine>, EngineAliasesOf<Engine>>`, both exported from `@e2e-dev/core`. `Host`, `Session`, and `CoreFixtures` now take the members an engine adds to `context` (and `Host` and `Session` its deprecated aliases) in place of a fixtures type. `WebEngine` takes no type arguments, and `MobileEngine` and `DesktopEngine` take only `Platform`.
  - `app`, `screen`, and `context` are test fixtures on every engine. On mobile, `beforeAll`, `afterAll`, and worker fixtures no longer get `device`, `app`, or `screen`: move that setup to `beforeEach` or to a test fixture. A fixture that installs the build once per device keys on `context.metadata.deviceId`.
  - `context.waitForDownload()` and `context.waitForDownloads()` return the saved file itself: `path` is now its absolute path, the same as `absolutePath`, instead of a path relative to the attempt's artifacts. The report still keeps a copy as a `download` artifact.
  - Downloads land in the attempt's `downloads/` folder as `NNN.ext`, numbered past the highest already there, so the tests of a serial group never write over each other's. Only common extensions are kept (`.csv`, `.pdf`, `.json`, and so on); any other download is saved with none. The file `waitForDownload` returns is the test's own: it keeps the original bytes and is deleted when the test's context closes, while the report's copy is redacted.
  - A `video` mode a target or test sets, on an engine that can't record, fails each attempt with `UNSUPPORTED_CAPABILITY` as its handle opens, where it failed the run with `UNSUPPORTED_ARTIFACT` before any test. `UNSUPPORTED_ARTIFACT` is gone. A setup test on an engine without storage fails with `UNSUPPORTED_CAPABILITY` when it saves its session, not at collection.
  - Recordings no longer key on an engine contract version, so every recording made before this release misses the cache once: a run records it again, and under `cache.strict` or `--strict-cache` the step fails with `REPLAY_STALE` until a read-write run re-records it. Commit the new entries and delete the old ones.
  - `SessionState.export()` writes `session-state-2` documents, whose state no longer names a format and version. `SessionState.import()` refuses a `session-state-1` document with `SESSION_INVALID`; save the state again and export it. It checks the document's authentication before its expiry, so an edited `expiresAt` is `SESSION_INVALID`, not `SESSION_EXPIRED`. The `session-1` files a run keeps for its setup tests' saved sessions changed the same way; they live only for one run, so there is nothing to migrate. An Electron target's app identity is its declared `appPath` with `/` separators, and a packaged app named by `executablePath` alone has none unless `app.identity` names it; a mobile target's `appPath` identity uses `/` on every OS. Saved sessions and recordings keyed on those identities miss once.
  - On mobile, each worker drives its device under the agent-device session `e2e-p<pid>-<run id>-t<target>-<slot>`, or `<session>-p<pid>-<run id>-t<target>-<slot>` with the `session` option, where `<target>` is a short hash of the target's name, and a `context.create()` context under the worker's session with `-ctx-<id>` added, owned by the worker's own pid. Every run, nested `launch()`, and mobile target has sessions of its own, and a later run closes sessions of exactly that shape left by a killed pid. There is no lock file.
  - `context.create()` works on mobile: the new context runs on another free device of the target's pool, and fails with `UNSUPPORTED_CAPABILITY` when none is free or the pool is leased.
  - `e2e run --device` sets `E2E_DEVICE`, which every `mobile()` target reads in place of its `device` option. You can set `E2E_DEVICE` yourself. `--device` no longer fails with `TARGET_REQUIRED` or `UNSUPPORTED_CAPABILITY`. A `context.create()` context takes another free device of the target's pool, not the one `E2E_DEVICE` names.
  - `app.linkBase` is checked by `mobile()`, and `web()`, `bidi()`, `electron()`, and `desktop()` refuse it with `INVALID_CONFIG`. On mobile, `agent.act()` now also exposes the `navigate` tool. It and `app.open(path)` open web URLs, and with `app.linkBase` relative paths and links on the link base's own scheme. Every other scheme (`tel:`, `sms:`, another app's) is `POLICY_DENIED`, and so is a URL with credentials the agent names; a test opens any deep link with `context.openLink()`.
  - `desktop({ attach: true })` works in a test run too, not only in an `e2e mcp` session. It is still macOS only.
  - `launch()` hosts from `@e2e-dev/core` and `e2e mcp` sessions may share one engine instance, each on a worker of its own: a second `launch()` on one instance, or an `open_session` on one a `launch()` host drives, no longer fails with `WORKER_PROTOCOL`.
  - `launch()` from `@e2e-dev/core` takes one `onEvent` callback in place of `onNotice`, which fails with `INVALID_ARGUMENT`. Progress arrives as `{ type: 'notice', message }`, beside what the app did on its own (`console`, `pageError`, `network`, `system`, `navigation`) and `{ type: 'error', error }` for a failure on a path no call awaited, such as a throwing route handler. Every event arrives with the session's secrets redacted, and a listener that throws or rejects is ignored. Its `env` option is now the environment the config and its secrets resolve against; an engine reads `process.env` itself. Its `app` takes any field the engine's `validate` takes, so a third-party engine's own fields work, and refuses `command`, `readyUrl`, and `environment` with `INVALID_ARGUMENT`.
  
    ```ts
    // Before
    await launch(web(), { onNotice: (message) => console.log(message) });
  
    // After
    await launch(web(), {
      onEvent: (event) => {
        if (event.type === 'notice') console.log(event.message);
      },
    });
    ```
  
  For engine authors, this is engine contract 2, a clean break with no support for contract 1:
  
  - The engine holds only `name`, `version`, `platform`, `validate`, `doctor`, `prepare`, and an optional `start`. An engine without `start` opens handles that declare nothing, for tests that drive no UI: `defineEngine({ name: 'empty', version: '1.0.0', platform: 'none' })`. `spiVersion` is gone from `defineEngine()`, `Engine`, and `EngineHandle`, and so are `ENGINE_SPI_VERSION` and `EngineSpiVersion`. `report-1` drops `target.engine.spiVersion` too, and `target.capabilities`, `target.artifactCapabilities`, and `target.stateCapability` with it. `defineEngine<WorkerData, Platform, Extension>` refuses any other key, and an operation declared on the engine fails with `INVALID_CONFIG`. `engine.capabilities` and the `EngineCapability` type are gone.
  - The lifecycle is `prepare` (once per run, returns `workers: WorkerData[]` for at most `maxWorkers` and an optional `dispose`), `start` (once per worker or host, gets its own `worker` entry and returns an `EngineWorker`), and `worker.open()` (one handle per test context, called again for `context.create()`), each torn down with `dispose({ signal, timeoutMs?, reuseSignal? })`. `timeoutMs` is the cleanup budget left when the dispose starts. `reuseSignal` is an `AbortSignal`: while it is not aborted, keep the lease for the replacement worker; it aborts when the run revokes the permission, so watch it until the dispose settles. `init`, `startAttempt`, `settleAttempt`, `endAttempt`, `finish`, `sibling`, `isolation`, `workers`, and the `env` hand-off are gone.
  - Every operation is a member of the `EngineSessionHandle` that `worker.open()` returns, with an `EngineCall` (was `OperationContext`) last: `observe`, `locate`, `perform` with `actions`, `performAt` with `pointerActions`, `readStyle`, `measureViewportIntersection`, `info`, `navigate({ url })`, `back`, `resize`, `restart`, `reset`, `flush`, and the groups `keyboard.{type, press, dismiss}`, `screens.{list, focus, close, open}`, `storage.{get, set}` (was `state.capture` and `state.restore`), and `artifacts.{screenshot, startVideo, stopVideo}`. What a handle declares is what the target can do while it is open, so two handles of one engine may differ. Members are called on the handle, so a class instance works as one. A handle without `dispose()` fails the attempt with `ENGINE_FAILURE`, and so does one that declares half a capability: `perform` without `actions` or with no `kinds` (and the same for `performAt` and `pointerActions`), a `keyboard`, `screens`, `storage`, or `artifacts` group missing a required method, or `startVideo` without `stopVideo`.
  - `navigate({ url })` receives the URL as the test or the agent wrote it, a path included, and the engine resolves it and enforces its own scheme policy: core no longer resolves or checks it, and no longer reads `app.linkBase`, which reaches `validate` and `app.declared` like `bundleId`. A browser engine resolves it against the new `EngineApp.base` (the app's normalized URL on the run's port, type `NormalizedBaseUrl`) with `resolveNavigationUrl` from `e2e/engine`, which throws `APP_URL_REQUIRED` for a path with no base URL and `POLICY_DENIED` for a refused scheme.
  - Binary data is a `Blob` on all four surfaces, and no file path crosses the contract: `artifacts.screenshot` returns a PNG `Blob`, a recorded `VideoSegment` is `{ data: Blob, startedAt }`, `EngineStorageData.data` is a `Blob`, and a `download` event carries `data: Blob`. `openAsBlob()` from `node:fs` hands over a file on disk without reading it into memory.
  - `open()` gets `onEvent`, `traced`, and the resolved `basicAuth`, which `EngineApp.declared` no longer carries. `prepare`, `start`, and `doctor` get `onEvent` too, for `{ type: 'notice', message }` events, in place of `onNotice`. A handle reports progress as `notice` events and a failure no step awaited as `{ type: 'error', error }`, beside what the app did: there is no `onError`.
  - `validate(app, { fileApp })` replaces `validateApp` and may return an `appIdentity`. Core now accepts a `file:` app for any engine, and an engine that can't read the runner's disk refuses it there; `fileApps` is gone. `secrets`, `resolveSecret`, `tapModifiers` (now `actions.modifiers`), `pointerActions` as a list (now `{ kinds }`), `viewportIntersection` (now `measureViewportIntersection`), `fullPageScreenshots`, `selectsDevice`, `grantsAllPermissions`, and `launchArgumentValues` are gone.
  - The handle's `extend(step, screen)` replaces `fixtures` and `members`. It returns `context` members, copied flat onto `context`, `metadata`, which `context.metadata` reads, `screen` members, `agentTools`, and `aliases`, the deprecated top-level fixtures an engine keeps (`browser`, `device`, `electron`, or `desktop`; a new engine declares none). A member named after a core one is `INVALID_CONFIG`. `step` builds recorded steps with a budget; `extraTime` is gone, and a step whose arguments ask for more time returns `'test'` from its `timeout` function. `expectable`, `customLocator`, and `scopeScreen` from `@e2e-dev/core/engine` build matchers and locators. A `LocatorExpression` takes an open `{ kind: 'custom', type, value, source?, scope? }` node in place of `selector` and `frame`.
  - The out-of-process engine protocol is removed. Engines run in-process through `defineEngine()`: `connectEngine`, `serveEngine`, `describeEngine`, `spawnTransport`, `socketTransport`, `loopbackTransport`, `ENGINE_METHODS`, `ENGINE_PROTOCOL_VERSION`, `EngineManifest`, and their types are gone, with no replacement. An engine that drives another machine or device opens its own connection to it. `schema/engine-manifest-v1.schema.json` and `schema/session-state-v1.schema.json` are removed.
  - `prepare` worker entries must be JSON values, in `launch()` as in `e2e run`.
  - `ProviderRecordingTarget.artifactsDir` is now `dir`: the engine's own directory the provider's recording is saved into. `expressionSelectors` and `EngineHostIdentity` are gone.
- Updated dependencies [[`d7091af`](https://github.com/e2e-inc/e2e/commit/d7091af2878c8562d5c416ff85b7bbd47126910f), [`8a91324`](https://github.com/e2e-inc/e2e/commit/8a9132469505fa27e35c905da2b6de782de59086), [`2543b90`](https://github.com/e2e-inc/e2e/commit/2543b901b78afddd79fbb7fff7273b44302fd062), [`52dd889`](https://github.com/e2e-inc/e2e/commit/52dd889f73080f7f5f004490d44903b7ce3de193), [`137e3a6`](https://github.com/e2e-inc/e2e/commit/137e3a6c042971a4306f9c14c0116118a4602064), [`9dbe1d5`](https://github.com/e2e-inc/e2e/commit/9dbe1d536536d3f7e2728f219c13764127567d2e)]:
  - @e2e-dev/dom@0.0.1
