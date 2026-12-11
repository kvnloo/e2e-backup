# @e2e-dev/bidi

## 0.0.1

### Patch Changes

- [#2681](https://github.com/e2e-inc/e2e/pull/2681) [`64b5902`](https://github.com/e2e-inc/e2e/commit/64b590249c880266d8784273120182be5cccc951) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Fix `browser.cookies()` reporting `sameSite: 'None'` for cookies without a `SameSite` attribute on `bidi()` targets (now `'Lax'` on Chromium, omitted on Firefox).

- [#2680](https://github.com/e2e-inc/e2e/pull/2680) [`cb99963`](https://github.com/e2e-inc/e2e/commit/cb99963f5ee2edfd5e302307152a833ed8b40b53) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Fix `dragTo` and `swipeTo` on `bidi()` targets doing nothing when the page cancels `dragstart`.

- [#2652](https://github.com/e2e-inc/e2e/pull/2652) [`94f688b`](https://github.com/e2e-inc/e2e/commit/94f688b6c7688e25989bb137d1233f2ab3426e42) Thanks [@kdy1](https://github.com/kdy1)! - Add `@e2e-dev/bidi`, an experimental browser engine driving Chromium and Firefox over W3C WebDriver BiDi.
  
  ```ts
  import { bidi } from '@e2e-dev/bidi';
  
  export default defineConfig({
    targets: [{ name: 'firefox', engine: bidi({ browser: 'firefox' }), app: { url } }],
  });
  ```
  
  Supports `screen` locators/actions, frames, `agent` steps, masked screenshots, sessions, and core `browser` methods (`locator`, `frameLocator`, `evaluate`, keyboard/mouse, cookies, `setViewport`, tabs, `onDialog`, `expect(browser)`). Routes, clock, video, downloads, permissions, and browser providers are not supported yet.

- [#2948](https://github.com/e2e-inc/e2e/pull/2948) [`01dc553`](https://github.com/e2e-inc/e2e/commit/01dc5534e24ee75a5def014a97730c5f7b35d707) Thanks [@kdy1](https://github.com/kdy1)! - Skip the per-tab pointer reset on Chromium, and run it on headless Firefox only when a previous tab moved the pointer away from `(0, 0)`. Headed Firefox still resets every new tab.

- [#2834](https://github.com/e2e-inc/e2e/pull/2834) [`aa50b7f`](https://github.com/e2e-inc/e2e/commit/aa50b7ffc7b4a608771acbb23299f089dc67fa6c) Thanks [@kdy1](https://github.com/kdy1)! - Improve `@e2e-dev/bidi` page-call speed and CPU usage by loading its in-page reader once per document instead of on every call.

- [#2946](https://github.com/e2e-inc/e2e/pull/2946) [`200b5f7`](https://github.com/e2e-inc/e2e/commit/200b5f750a6cb1a47d91d6301787825754ae299f) Thanks [@kdy1](https://github.com/kdy1)! - Register the page reader's preload scripts once per browser session instead of once per attempt.

- [#2840](https://github.com/e2e-inc/e2e/pull/2840) [`ac06727`](https://github.com/e2e-inc/e2e/commit/ac06727631edca98184bd40e3add49a4cd73b76e) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Fix `@e2e-dev/bidi` observations exposing elements behind stacked modal dialogs when focus is outside both dialogs.

- [#2682](https://github.com/e2e-inc/e2e/pull/2682) [`8cec56d`](https://github.com/e2e-inc/e2e/commit/8cec56d3c341c9e7c2323606caa35cea537de9c1) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Fix agent `typeText` with `replace` appending instead of clearing existing text inside an iframe on `bidi()` targets.

- [#2947](https://github.com/e2e-inc/e2e/pull/2947) [`e613a33`](https://github.com/e2e-inc/e2e/commit/e613a335cb052c94b4ec24a43462627a990b10d6) Thanks [@kdy1](https://github.com/kdy1)! - Configure the viewport once per user context before creating tabs instead of resizing each tab separately.

- [#2683](https://github.com/e2e-inc/e2e/pull/2683) [`08f1edb`](https://github.com/e2e-inc/e2e/commit/08f1edbb8fecdaefc30e8f487d0969e7fa0743e5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Fix timed-out steps on `bidi()` and `electron()` targets occasionally dispatching one more input after the deadline.

- [#2689](https://github.com/e2e-inc/e2e/pull/2689) [`9f760ec`](https://github.com/e2e-inc/e2e/commit/9f760ece90a135543056889a4f86aa10f5d55a93) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** Pin `screen` and `app` to the first screen (first tab or window) instead of following the active tab or window, and introduce the `context` fixture for multi-screen and multi-user tests.
  
  A test that opens a popup or second window and reads it through `screen`, `app.screenshot()`, or `expect(screen).toHaveScreenshot()` still compiles, but now reads the first screen (same for `session.screen` in `launch()`). Locators on `screen` that find nothing while another screen is active hint toward `context.waitForScreen()` and `context.screens()`.
  
  #### Migration
  
  ```ts
  // Before: screen followed the popup
  test('pays in the popup', async ({ app, screen, browser }) => {
    await app.open('/cart');
    await browser.waitForPopup(() => screen.getByRole('button', 'Pay').tap());
    await screen.getByRole('button', 'Confirm').tap();
  });
  
  // After: each popup or window is its own screen
  test('pays in the popup', async ({ app, screen, context }) => {
    await app.open('/cart');
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
    await popup.getByRole('button', 'Confirm').tap();
  });
  ```
  
  - `context.waitForScreen()` does not activate the new screen; call `popup.activate()` before `agent.act()` or engine fixtures that target the active screen.
  - Tests that open a window in `beforeEach` or read a separate desktop dialog window must grab it with `context.screens({ title })`.
  - `context` is now a built-in fixture name; rename any `test.extend()` or engine fixture named `context`.
  
  #### Multi-screen, keyboard, and multi-user APIs
  
  - **`context` and screens**: `context.screens({ title, url })`, `context.waitForScreen(() => trigger)`, `context.waitForScreen({ title, url })`, and `context.newScreen()` (web/bidi). Each screen exposes `title()`, `isClosed()`, `isActive()`, `activate()`, `close()`, plus `url()`, `goto()`, `locator()`, `evaluate()` on web/bidi, and `url()`, `locator()`, `evaluate()`, `reload()` on Electron.
  - **`screen.keyboard`**: `type()` and `press()` target focus on that screen (bringing the window forward on desktop); `screen.keyboard.dismiss()` hides the on-screen keyboard on mobile.
  - **`context.create({ name, session })`**: creates a second isolated user on web, bidi, Electron, and mobile (with its own `app`, `screen`, `agent`, report steps, video, and recordings). Pair with the new `sessions` test option to run session setup tests first; test filter candidates now expose `setupFiles`.
  - **Web and BiDi**: `browser.waitForResponse()`, `waitForRequest()`, and `waitForDownload()` listen across all tabs; BiDi opens a tab on navigation when none is open and fails stale background-tab node ids with retryable `NODE_STALE`.
  
  #### Deprecations (removed no earlier than June 7, 2027)
  
  Deprecated in favor of `context` screens: `browser.tabs()`, `browser.waitForPopup()`, `browser.newTab()`, `BrowserTab`, `electron.windows()`, `electron.activeWindow()`, `electron.waitForWindow()`, `electron.window()`, `ElectronWindow`, `desktop.windows()`, `desktop.waitForWindow()`, `desktop.window()`, `DesktopWindow`, and `WindowMatcher`.
  
  #### For engine authors
  
  Declare `screens: { list, focus, close, open? }` and read `EngineCall.screenId` (`FIRST_SCREEN` or an id from `list`); `extend()` adds members to `context` and each `screen`, and `context.create()` opens another handle on the same worker. `@e2e-dev/web`, `@e2e-dev/bidi`, `@e2e-dev/electron`, and `@e2e-dev/desktop` now require `@e2e-dev/core` and `e2e` 0.27.0+.

- [#2719](https://github.com/e2e-inc/e2e/pull/2719) [`137e3a6`](https://github.com/e2e-inc/e2e/commit/137e3a6c042971a4306f9c14c0116118a4602064) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` and `bidi()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`).
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - Fix `bidi()` role queries matching `aria-hidden` nodes and missing label-drawn checkboxes/radios.
  - `@e2e-dev/electron` and `@e2e-dev/bidi` now require `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- [#2830](https://github.com/e2e-inc/e2e/pull/2830) [`ec08886`](https://github.com/e2e-inc/e2e/commit/ec0888675d127e7abbfef102444e07d4d705a410) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** Move engine members flat onto `context`, move `locator()`/`frameLocator()` onto `screen`, move `basicAuth` to `app.basicAuth`, and ship engine contract 2.
  
  Engine methods now live directly on `context` (`context.cookies()`, `context.setLocale()`, `context.waitForDownload()`), with `context.platform` narrowing types across multi-engine configs and `context.metadata` exposing runtime details. `browser`, `device`, `electron`, and `desktop` remain as deprecated aliases.
  
  #### Migration for tests and configs
  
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
  
  ```ts
  // Before: @e2e-dev/core launch()
  await launch(web(), { onNotice: (message) => console.log(message) });
  
  // After
  await launch(web(), {
    onEvent: (event) => {
      if (event.type === 'notice') console.log(event.message);
    },
  });
  ```
  
  - **`app.basicAuth`**: move `web({ basicAuth })` to `app: { url, basicAuth: { username, password } }` (type `EngineBasicAuth` replaces `WebBasicAuth`; plain passwords must be 6+ chars and are auto-redacted).
  - **Test-scoped fixtures**: `app`, `screen`, and `context` are test-scoped on every engine (move mobile `beforeAll`/`afterAll`/worker setup to `beforeEach` or test fixtures keyed on `context.metadata.deviceId`).
  - **Downloads and sessions**: `waitForDownload()` returns an absolute `path` (unredacted test copy, cleaned on context close); `SessionState` moves to `session-state-2` (re-export old `session-state-1` files); recordings miss once and must be re-recorded under `--strict-cache`.
  - **Report steps and errors**: step names move to `context.*` (`context.goto`, `context.setLocale`, etc.); `UNSUPPORTED_ARTIFACT` is removed in favor of `UNSUPPORTED_CAPABILITY`.
  - **Additional capabilities**: `context.create()` now works on mobile pools, `desktop({ attach: true })` works in test runs, `e2e run --device` sets `E2E_DEVICE`, `mobile()` exposes the agent `navigate` tool, `launch()` hosts and MCP sessions can share an engine instance, and `MobileMetadata`/`DesktopMetadata` drop redundant `platform` and type args.
  
  #### Migration for engine authors (engine contract 2)
  
  Clean break from contract 1; see [Writing an engine](https://e2e.com/docs/writing-an-engine) and [Engine reference](https://e2e.com/docs/reference/engine):
  
  - **Lifecycle**: `defineEngine` holds only `name`, `version`, `platform`, `validate(app, { fileApp })`, `doctor`, `prepare` (returning JSON `workers`), and optional `start` -> `EngineWorker` -> `worker.open()` -> `EngineSessionHandle`, each disposed with `dispose({ signal, timeoutMs?, reuseSignal? })`. Removes `spiVersion`, `capabilities`, `init`, `startAttempt`, `settleAttempt`, `endAttempt`, `finish`, and the out-of-process engine protocol (`connectEngine`, `serveEngine`, transports, `engine-manifest-v1`).
  - **Handle operations and extensions**: operations live on `EngineSessionHandle` with `EngineCall` last (`keyboard.*`, `screens.*`, `storage.*`, `artifacts.*`); `extend(step, screen)` replaces `fixtures`/`members`; `navigate({ url })` passes raw URLs (use `resolveNavigationUrl` with `EngineApp.base`); binary payloads (`screenshot`, `VideoSegment`, `storage`, `download`) use `Blob`; progress/unawaited errors use `onEvent`.

- [#2891](https://github.com/e2e-inc/e2e/pull/2891) [`c650808`](https://github.com/e2e-inc/e2e/commit/c650808d7e3c4922ef6904de15e0efc8031d0333) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Web and BiDi record the dimensions passed to a successful `context.setViewport()` call even if the caller changes the size object while the resize is pending. Web records its configured device scale factor. Step reports omit invalid viewport metadata and discard extra fields supplied by an engine.
- Updated dependencies [[`d7091af`](https://github.com/e2e-inc/e2e/commit/d7091af2878c8562d5c416ff85b7bbd47126910f), [`8a91324`](https://github.com/e2e-inc/e2e/commit/8a9132469505fa27e35c905da2b6de782de59086), [`2543b90`](https://github.com/e2e-inc/e2e/commit/2543b901b78afddd79fbb7fff7273b44302fd062), [`52dd889`](https://github.com/e2e-inc/e2e/commit/52dd889f73080f7f5f004490d44903b7ce3de193), [`137e3a6`](https://github.com/e2e-inc/e2e/commit/137e3a6c042971a4306f9c14c0116118a4602064), [`9dbe1d5`](https://github.com/e2e-inc/e2e/commit/9dbe1d536536d3f7e2728f219c13764127567d2e)]:
  - @e2e-dev/dom@0.0.1
