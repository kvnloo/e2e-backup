# @e2e-dev/dom

## 0.0.1

### Patch Changes

- Fix `toHaveValue`, `inputValue()`, `toBeChecked`, and `isChecked()` reading an `<input>`, `<select>`, or `<option>` moved into the page from a same-origin iframe as empty or unchecked. Such a control keeps the iframe's prototypes, and its value and checked state are now read like any other control's. ([#3613](https://github.com/e2e-inc/e2e/pull/3613))

- Fix `toHaveValue`, `inputValue()`, and `toBeEditable` failing with "not a form control" on a `contenteditable` editor copied or moved from another frame or window, such as a draft cloned into a print-preview popup. The editor now reads as a `textbox` whose value is its rendered text. ([#3561](https://github.com/e2e-inc/e2e/pull/3561))

- Fix `screen.tree()` and `getByLabel()` failing when a page stores its own data in a `labels` property of an element that is not a form control, such as `card.labels = ['urgent']` on a custom element. ([#3466](https://github.com/e2e-inc/e2e/pull/3466))

- Roles and ARIA boolean states are read without case sensitivity, as browsers read them. A template that writes `role="Button"` or `aria-checked="TRUE"` now reports the role and the checked, expanded, pressed, selected, and disabled states, where the tree used to drop them while `getByRole` already matched. A recording made from such a page can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`. ([#2878](https://github.com/e2e-inc/e2e/pull/2878))

- Fix `inputValue()` and `toHaveValue()` reading a custom `combobox`, `textbox`, or `searchbox` that is not a native form control as `""`, so `toHaveValue('')` passed after the user picked an option. They now read the text the widget shows, such as the option a select-only combobox displays, as Chromium reports its value. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element styled `text-transform: capitalize` that also holds an open shadow root reading words in a different case than Chromium draws them. `<button lang="ja">日本語help</button>` now reads `日本語Help`. ([#3628](https://github.com/e2e-inc/e2e/pull/3628))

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

- Fix `tap()`, `toBeVisible()` and other locator reads failing with `EVALUATE_FAILED` (`RangeError: Maximum call stack size exceeded`) on a page whose DOM is nested about 1,500 levels deep, which Chromium still renders. ([#3638](https://github.com/e2e-inc/e2e/pull/3638))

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

- Fix `inputValue()` and `toHaveValue` reading a `contenteditable` editor as empty after a user presses Enter in it. The blank lines it renders are now part of its value, as `innerText` reads them; an editor holding only the `<p><br></p>` of an empty line still reads `''`. ([#3597](https://github.com/e2e-inc/e2e/pull/3597))

- Speed up locator actions and assertions in `@e2e-dev/electron`. Fix mouse moves and scrolling that could stall for a second at a time in hidden Linux windows. ([#3031](https://github.com/e2e-inc/e2e/pull/3031))
  
  Keep locators working after a `javascript:` link replaces the document. Treat arguments after `--` as app arguments when choosing Chromium switches.

- Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`). ([#2719](https://github.com/e2e-inc/e2e/pull/2719))
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - `@e2e-dev/electron` now requires `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- Fix row, cell, and other names computed from content dropping the controls inside them: a checkbox now adds its `<label>` text and a file input adds "Choose File", so `getByRole('row', { name: 'Done Audit' })` finds a row whose checkbox is labelled "Done". ([#3469](https://github.com/e2e-inc/e2e/pull/3469))

- Fix `isEnabled()`, `toBeEnabled()`, `toBeDisabled()`, `getByRole(..., { disabled: true })`, and raw `role=...[disabled]` selectors in Chromium reading a `<fieldset disabled>` itself and every option of a `<select disabled>` as disabled. As in Playwright, only the controls inside the fieldset and the select itself are disabled. ([#3674](https://github.com/e2e-inc/e2e/pull/3674))

- Fix `file:` app observations reading child frames that navigated away from blank/`srcdoc` or reporting a stale local file location. ([#2746](https://github.com/e2e-inc/e2e/pull/2746))

- Fix exact `getByLabel()` missing a field whose `<label>` is hidden, such as `<label for="code" hidden>Reference code</label>`. A hidden label still labels its field, as the substring and `RegExp` forms and Playwright's `getByLabel` already read it. ([#3605](https://github.com/e2e-inc/e2e/pull/3605))

- Fix `textContent()`, `toHaveText`, and `toContainText` on a `visibility: hidden` element reading its hidden text beside a child that sets `visibility: visible`. `<div style="visibility:hidden">$3150 <span style="visibility:visible">Pending</span></div>` now reads `Pending`, as `innerText` does. ([#3635](https://github.com/e2e-inc/e2e/pull/3635))

- Fix `toBeFocused()` passing on an element in an iframe, such as the body of an iframe rich-text editor, while focus is in another document. An element now counts as focused only when its document has focus, as in Playwright. ([#3668](https://github.com/e2e-inc/e2e/pull/3668))

- Fix exact `getByLabel()` missing a field whose `<label>` splits one word across flex or grid items, such as `<span>계정</span><span>번호</span>`. The label now also matches as the joined word, as Playwright's `getByLabel` reads it. ([#3627](https://github.com/e2e-inc/e2e/pull/3627))

- Fix exact `getByLabel()` matching a field by its `<label>` when an `aria-label` names it, which made a page with a header `aria-label="Search"` box and a labelled member search fail with `LOCATOR_AMBIGUOUS`. A field now matches by its `aria-labelledby` text, else its `aria-label`, else its `<label>`, as Playwright's `getByLabel` reads it. ([#3664](https://github.com/e2e-inc/e2e/pull/3664))

- Fix the first `getByRole()`, `getByLabel()`, or other locator read on Chromium taking tens of seconds on a page with thousands of form controls, such as a table with a checkbox and a button on each row. ([#3467](https://github.com/e2e-inc/e2e/pull/3467))

- Fix exact `getByLabel()` missing a field whose `<label>` holds an `<img alt>`, an `aria-hidden` marker, or hidden text, such as `getByLabel('Email *')` for `Email <span aria-hidden="true">*</span>`. A `<label>` or `aria-labelledby` target now matches by its text content, as Playwright's `getByLabel` reads it, and still by the text it shows. ([#3664](https://github.com/e2e-inc/e2e/pull/3664))

- Fix exact `getByLabel()` missing a field whose label marks a word break with a zero-width space or a soft hyphen (`&shy;`). `getByLabel('Coworker')` now matches `<label>Co&shy;worker</label>`, as the substring form already did. ([#3624](https://github.com/e2e-inc/e2e/pull/3624))

- Fix `screen.tree()` showing an empty page when a modal `<dialog>` is open inside an `inert` ancestor. The dialog and its controls now appear, as the browser keeps them interactive. ([#3470](https://github.com/e2e-inc/e2e/pull/3470))

- Fix a native `<option>` with a `label` attribute being named by its text, so `getByRole('option', 'Compact layout')` and `screen.tree()` now name `<option label="Compact layout">Compact</option>` by its label, as Chromium and Playwright do. ([#3576](https://github.com/e2e-inc/e2e/pull/3576))

- Fix `inputValue()` and `toHaveValue()` reading an `<option>` as its `value` attribute, whether or not it was selected, so a test aimed at an option instead of its `<select>` passed. Both now refuse an option as not a form control, as Playwright does. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix a button or link containing an icon marked `role="presentation"` or `role="none"` taking the icon's `alt` or `title` into its name, so `getByRole('button', { name: 'Close' })` and `locator('role=button[name="Close"]')` now find `<button><img role="presentation" alt="icon">Close</button>`. ([#3468](https://github.com/e2e-inc/e2e/pull/3468))

- Fix a button or link that holds an `<svg role="presentation">` or `<svg role="none">` taking the icon's `<title>` into its name, and any svg's `<desc>` text, so `getByRole('button', 'Bookmark guide')`, `toHaveAccessibleName()`, and `screen.tree()` now read `<button><svg role="presentation"><title>Star icon</title></svg>Bookmark guide</button>` as Chromium does. ([#3621](https://github.com/e2e-inc/e2e/pull/3621))

- Fix `screen.waitForURL` and browser routes missing URLs when a query or fragment glob follows a dot segment or a literal host. For example, `/api/archive/..?page=*` now matches `/api/?page=2`. ([#3315](https://github.com/e2e-inc/e2e/pull/3315))

- Fix `getByRole` with `checked` or `pressed` matching a mixed control, such as an indeterminate checkbox or `aria-pressed="mixed"`, inside a closed shadow root or in an Electron app. A mixed control now matches neither `true` nor `false`, as in Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  In Chromium and Electron, `getByRole` now finds options in a closed `<select>` and zero-size elements that remain in the accessibility tree. Text reads on hidden elements now use `textContent`.
  
  Engine authors can use `resolveExpression` with `mixed` to identify mixed controls and `roleHidden` to supply a full accessibility-tree hidden predicate for role queries while keeping `offTree` additive. See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).

- Fix endless CSS animations on Chromium ignoring `animation-play-state` after any screenshot, so a ticker's Pause button or hover-to-pause stopped working. After `screen.screenshot()`, `locator.screenshot()`, `toHaveScreenshot()`, or an agent observation, the animation now goes on from where it was. ([#3671](https://github.com/e2e-inc/e2e/pull/3671))

- Fix screenshots on Chromium and Electron picking up the app's own popover styles: a `::backdrop` rule for popovers no longer dims the image, and a page with no secure field to mask no longer matches `:popover-open` while it is captured. ([#3441](https://github.com/e2e-inc/e2e/pull/3441))

- Fix screenshots on Chromium drawing CSS scroll-driven animations (`animation-timeline: scroll()` or `view()`) without their scroll progress. `screen.screenshot()`, `locator.screenshot()`, and `toHaveScreenshot()` now show a reading-progress bar or a `view()` fade-in as the page shows it. ([#3623](https://github.com/e2e-inc/e2e/pull/3623))

- Fix `screen.tree()` leaving out `selection="..."` for a focused `contenteditable` editor inside a shadow root, such as a web component's rich text field. ([#3577](https://github.com/e2e-inc/e2e/pull/3577))

- Fix `toBeFocused()` failing on a custom element whose shadow tree holds focus, such as a field that uses `delegatesFocus`. The host now counts as focused, as it matches `:focus` and Playwright's `toBeFocused()` passes on it. ([#3668](https://github.com/e2e-inc/e2e/pull/3668))

- Fix `toHaveText`, `toContainText`, and `textContent()` dropping a space or line break that an open shadow root draws between two runs of text, so `<p>Shared by<note-separator></note-separator><span>Mina</span></p>` with a root holding `' '` now reads `Shared by Mina`. ([#3588](https://github.com/e2e-inc/e2e/pull/3588))

- Fix `toHaveText`, `toContainText`, and `textContent()` missing text an open shadow root renders, which `filter({ hasText })` already matched. ([#3400](https://github.com/e2e-inc/e2e/pull/3400))
  
  A host such as `<cart-total>` now reads `Total: $5.00` instead of an empty string, so `not.toContainText` on it no longer passes by accident. Text in a closed shadow root stays unread, as in Playwright.

- Fix the first locator read or observation on Chromium taking seconds, or timing out, on a page with thousands of `content-visibility: auto` rows or closed `<details>` elements. `getByRole('button').count()` on 8,000 such rows drops from about 13 s to 0.3 s, so a `tap()` on the last row no longer times out. ([#3641](https://github.com/e2e-inc/e2e/pull/3641))

- Fix `inputValue()`, `isChecked()`, `isEnabled()`, `isDisabled()`, `toHaveValue()`, `toBeChecked()`, `toBeEnabled()`, `toBeDisabled()`, and `toBeEditable()` reading a `<label>` itself instead of the control it labels, so a page object could `fill()` or `check()` a field through its label but not verify it. These reads now follow a label to its control and an element inside a button to that button, as actions and Playwright do. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix `locator.boundingBox()` on the web leaving out the stroke of an SVG shape, so a horizontal `<line>` with a 12-pixel stroke had a height of 0. The box now includes the stroke, as Playwright's does. ([#3633](https://github.com/e2e-inc/e2e/pull/3633))

- Fix `textContent()`, `toHaveText`, and `toContainText` ignoring CSS `text-transform` on SVG `<text>` when the element read also holds an open shadow root, so a chart label styled `uppercase` reads `MON`, as it is drawn, instead of `Mon`. ([#3632](https://github.com/e2e-inc/e2e/pull/3632))

- Fix `screen.tree()` dropping an element that holds its items through `aria-owns`, such as a `role="tree"` whose items a virtualized list renders elsewhere, and listing those items at the document root. The tree now lists each owned element under its owner when the owner comes first in the page and leaves it in place otherwise, as Playwright's `ariaSnapshot()` does. ([#3617](https://github.com/e2e-inc/e2e/pull/3617))

- Fix `screen.tree()` leaving out everything inside an inline `<svg>`. The tree now lists the controls, links and text an SVG draws (a map pin with `role="button"`, a chart label) under the SVG's image, where `getByRole()` already found them. ([#3581](https://github.com/e2e-inc/e2e/pull/3581))

- Fix `screen.tree()` listing a web component's slotted content beside its shadow root instead of where the slot renders it. A dialog drawn in a shadow root now holds the body and buttons slotted into it, as Chromium's accessibility tree and Playwright's `ariaSnapshot()` show them, and a light child no slot takes is left out. ([#3630](https://github.com/e2e-inc/e2e/pull/3630))

- Fix `route`, `screen.waitForURL`, and the other URL glob matchers missing a URL when a wildcard host spells out the default port. For example, `http://*.test:80/**` now matches `http://app.test/home`. ([#3499](https://github.com/e2e-inc/e2e/pull/3499))

- Fix `frameLocator` chains reporting a visible box for an element that an outer iframe clips. Every frame around the element now clips its box, so locators and agent observations agree on what is visible. ([#3179](https://github.com/e2e-inc/e2e/pull/3179))
