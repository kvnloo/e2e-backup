# @e2e-dev/dom

## 0.0.1

### Patch Changes

- Fix `toHaveValue`, `inputValue()`, and `toBeEditable` failing with "not a form control" on a `contenteditable` editor copied or moved from another frame or window, such as a draft cloned into a print-preview popup. The editor now reads as a `textbox` whose value is its rendered text. ([#3561](https://github.com/e2e-inc/e2e/pull/3561))

- Fix `screen.tree()` and `getByLabel()` failing when a page stores its own data in a `labels` property of an element that is not a form control, such as `card.labels = ['urgent']` on a custom element. ([#3466](https://github.com/e2e-inc/e2e/pull/3466))

- Roles and ARIA boolean states are read without case sensitivity, as browsers read them. A template that writes `role="Button"` or `aria-checked="TRUE"` now reports the role and the checked, expanded, pressed, selected, and disabled states, where the tree used to drop them while `getByRole` already matched. A recording made from such a page can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`. ([#2878](https://github.com/e2e-inc/e2e/pull/2878))

- **Breaking:** Replace engine-defined fixtures with members on the automation context. ([#3098](https://github.com/e2e-inc/e2e/pull/3098))
  
  #### Migration
  
  Declare the context once. Tests receive the same `context`, `context.app` and `context.screen` as the `context`, `app` and `screen` fixtures.
  
  ```ts
  import type { ContextBase, EngineExtensionOf, EngineRuntime } from '@e2e-dev/core/engine';
  
  interface PrinterContext extends ContextBase<'printer'> {
    print(): Promise<void>;
  }
  
  type PrinterRuntime = EngineRuntime<EngineExtensionOf<PrinterContext>>;
  ```
  
  Return the runtime from `start()`. Implement `print` in the handle's `extend()` hook. The `screen` and `keyboard` hooks receive a bound step factory. Read `call.screenId` in each step. Return `{ screens, primaryId, activeId }` from `screens.list()`.
  
  Implement `navigate` and `back` on the session handle. Extensions cannot replace core screen methods. If your context declares metadata fields, supply the `metadata` object even when every field is optional.
  
  When you need a concurrency limit, return `{ limit }` from `provision()`. Engines reserving devices or browsers receive `demand` and return `resources`. Each runtime receives one JSON-safe `resource` in `start`. Use the opaque `id` from `launch` to name external recordings.
  
  For a context that declares `newScreen()`, implement `screens.open` on every handle. Implement `screens.url` to provide `screen.url()`. Implement `screens.title` for a direct title read, or core uses the title from `screens.list`.
  
  Replace `expectable` and `assertScreenLocator` with ordinary context or screen reads and `expect.poll()` in tests. The runner handles polling, negation and assertion messages. The internal DOM package drops `describeExpectedUrl`.

- Improve engine isolation across navigation and startup: ([#3080](https://github.com/e2e-inc/e2e/pull/3080))
  
  - Add `APP_UNREACHABLE` to `ENGINE_ERROR_CODES` so engines classify unreachable targets directly and core attaches its `app.url` / `app.command` recovery hint without parsing browser-specific error text.
  - Forward engine-specific `screen.navigate(url, options)` options through `EngineNavigateOptions.options` and share one `navigationLabel` rule across HTTP(S) URLs and custom-scheme deep links, so `@e2e-dev/mobile` uses core's `screen.navigate` directly.
  - Align MCP `open_session` and `e2e explore` startup to call `app.open()` whenever the engine implements `openApp`, treating an unconfigured target as nothing to open yet.

- Fix `isVisible()`, `toBeVisible()`, and `screen.tree()` treating a `display: contents` element that wraps a `<slot>` in a web component, such as a toolbar, as hidden when the slotted content is visible. ([#3471](https://github.com/e2e-inc/e2e/pull/3471))

- Add optional candidate filtering to full-document semantic reads so locators skip style and layout work on non-matching elements. ([#3052](https://github.com/e2e-inc/e2e/pull/3052))

- Compact compiled `dist/in-page/*.js` modules at build time with `@swc-next/transformer` to reduce the size of scripts serialized into browser documents. ([#3041](https://github.com/e2e-inc/e2e/pull/3041))

- Fix iframe frame selectors inside a form that has a control named `children`, which produced an invalid `nth-child(0)` path and broke reading and actions inside the frame. ([#3132](https://github.com/e2e-inc/e2e/pull/3132))

- Add `encodeJsonTransfer`, `decodeJsonTransfer`, `prefersBase64Transfer`, and `transferDocumentMetadataFunction` to the internal `@e2e-dev/dom` package, so the browser engines share how a read crosses the protocol. ([#2978](https://github.com/e2e-inc/e2e/pull/2978))

- Fix `getByLabel()` finding nothing, and form fields losing their `<label>` names in `screen.tree()` and `getByRole()`, on pages that replace `window.Document`, as MooTools does. ([#3419](https://github.com/e2e-inc/e2e/pull/3419))

- Fix screenshot masks not stopping animations inside shadow roots, which could move a masked password field or nested document while the screenshot is taken. ([#3130](https://github.com/e2e-inc/e2e/pull/3130))

- Share screenshot masking from `@e2e-dev/dom` in `@e2e-dev/electron` and fix visible text carets inside shadow roots that reset inherited styles. ([#2692](https://github.com/e2e-inc/e2e/pull/2692))

- Memoize `getComputedStyle` and `getBoundingClientRect` per element during a semantic read and skip `getClientRects` when the bounding box is non-empty. ([#3038](https://github.com/e2e-inc/e2e/pull/3038))

- Fix node actions and DOM modal detection so controls behind an open modal `<dialog>` (including lower stacked and nested modals) are treated as inert consistently across reading and actions. ([#3019](https://github.com/e2e-inc/e2e/pull/3019))

- Extract the internal browser in-page reader into `@e2e-dev/dom` for `@e2e-dev/web` (no public API or behavior change). ([#2686](https://github.com/e2e-inc/e2e/pull/2686))

- Share observation tree projection from `@e2e-dev/dom` across browser engines (no public API or behavior change). ([#2691](https://github.com/e2e-inc/e2e/pull/2691))

- Add `registry` and `all` options to the internal `@e2e-dev/dom` reader for engines without element handles. ([#2690](https://github.com/e2e-inc/e2e/pull/2690))

- Fix semantic border origin scaling under CSS zoom and transforms and guard DOM reads and screenshot masking against named `<form>` input shadowing. ([#3284](https://github.com/e2e-inc/e2e/pull/3284))

- Fix `getByRole()` mixed-state evaluation for explicit role overrides and indeterminate radios, and exclude name-prohibited roles, `aria-placeholder`, and editor placeholders from strict role accessible names. ([#3272](https://github.com/e2e-inc/e2e/pull/3272))

- Share URL glob matching across browser engines. ([#2903](https://github.com/e2e-inc/e2e/pull/2903))

- Speed up locator actions and assertions in `@e2e-dev/electron`. Fix mouse moves and scrolling that could stall for a second at a time in hidden Linux windows. ([#3031](https://github.com/e2e-inc/e2e/pull/3031))
  
  Keep locators working after a `javascript:` link replaces the document. Treat arguments after `--` as app arguments when choosing Chromium switches.

- Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`). ([#2719](https://github.com/e2e-inc/e2e/pull/2719))
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - `@e2e-dev/electron` now requires `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- Fix row, cell, and other names computed from content dropping the controls inside them: a checkbox now adds its `<label>` text and a file input adds "Choose File", so `getByRole('row', { name: 'Done Audit' })` finds a row whose checkbox is labelled "Done". ([#3469](https://github.com/e2e-inc/e2e/pull/3469))

- Fix `file:` app observations reading child frames that navigated away from blank/`srcdoc` or reporting a stale local file location. ([#2746](https://github.com/e2e-inc/e2e/pull/2746))

- Fix the first `getByRole()`, `getByLabel()`, or other locator read on Chromium taking tens of seconds on a page with thousands of form controls, such as a table with a checkbox and a button on each row. ([#3467](https://github.com/e2e-inc/e2e/pull/3467))

- Fix `screen.tree()` showing an empty page when a modal `<dialog>` is open inside an `inert` ancestor. The dialog and its controls now appear, as the browser keeps them interactive. ([#3470](https://github.com/e2e-inc/e2e/pull/3470))

- Fix a native `<option>` with a `label` attribute being named by its text, so `getByRole('option', 'Compact layout')` and `screen.tree()` now name `<option label="Compact layout">Compact</option>` by its label, as Chromium and Playwright do. ([#3576](https://github.com/e2e-inc/e2e/pull/3576))

- Fix a button or link containing an icon marked `role="presentation"` or `role="none"` taking the icon's `alt` or `title` into its name, so `getByRole('button', { name: 'Close' })` and `locator('role=button[name="Close"]')` now find `<button><img role="presentation" alt="icon">Close</button>`. ([#3468](https://github.com/e2e-inc/e2e/pull/3468))

- Fix `screen.waitForURL` and browser routes missing URLs when a query or fragment glob follows a dot segment or a literal host. For example, `/api/archive/..?page=*` now matches `/api/?page=2`. ([#3315](https://github.com/e2e-inc/e2e/pull/3315))

- Fix `getByRole` with `checked` or `pressed` matching a mixed control, such as an indeterminate checkbox or `aria-pressed="mixed"`, inside a closed shadow root or in an Electron app. A mixed control now matches neither `true` nor `false`, as in Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  In Chromium and Electron, `getByRole` now finds options in a closed `<select>` and zero-size elements that remain in the accessibility tree. Text reads on hidden elements now use `textContent`.
  
  Engine authors can use `resolveExpression` with `mixed` to identify mixed controls and `roleHidden` to supply a full accessibility-tree hidden predicate for role queries while keeping `offTree` additive. See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).

- Fix screenshots on Chromium and Electron picking up the app's own popover styles: a `::backdrop` rule for popovers no longer dims the image, and a page with no secure field to mask no longer matches `:popover-open` while it is captured. ([#3441](https://github.com/e2e-inc/e2e/pull/3441))

- Fix `toHaveText`, `toContainText`, and `textContent()` missing text an open shadow root renders, which `filter({ hasText })` already matched. ([#3400](https://github.com/e2e-inc/e2e/pull/3400))
  
  A host such as `<cart-total>` now reads `Total: $5.00` instead of an empty string, so `not.toContainText` on it no longer passes by accident. Text in a closed shadow root stays unread, as in Playwright.

- Fix `route`, `screen.waitForURL`, and the other URL glob matchers missing a URL when a wildcard host spells out the default port. For example, `http://*.test:80/**` now matches `http://app.test/home`. ([#3499](https://github.com/e2e-inc/e2e/pull/3499))

- Fix `frameLocator` chains reporting a visible box for an element that an outer iframe clips. Every frame around the element now clips its box, so locators and agent observations agree on what is visible. ([#3179](https://github.com/e2e-inc/e2e/pull/3179))
