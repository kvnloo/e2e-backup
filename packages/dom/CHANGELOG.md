# @e2e-dev/dom

## 0.0.1

### Patch Changes

- Roles and ARIA boolean states are read without case sensitivity, as browsers read them. A template that writes `role="Button"` or `aria-checked="TRUE"` now reports the role and the checked, expanded, pressed, selected, and disabled states, where the tree used to drop them while `getByRole` already matched. A recording made from such a page can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`. ([#2878](https://github.com/e2e-inc/e2e/pull/2878))

- Add `registry` and `all` options to the internal `@e2e-dev/dom` reader for engines without element handles (`@e2e-dev/bidi`). ([#2690](https://github.com/e2e-inc/e2e/pull/2690))

- Add `encodeJsonTransfer`, `decodeJsonTransfer`, `prefersBase64Transfer`, and `transferDocumentMetadataFunction` to the internal `@e2e-dev/dom` package, so the browser engines share how a read crosses the protocol. ([#2978](https://github.com/e2e-inc/e2e/pull/2978))

- Share screenshot masking from `@e2e-dev/dom` in `@e2e-dev/electron` and fix visible text carets inside shadow roots that reset inherited styles. ([#2692](https://github.com/e2e-inc/e2e/pull/2692))

- Extract the internal browser in-page reader into `@e2e-dev/dom` for `@e2e-dev/web` (no public API or behavior change). ([#2686](https://github.com/e2e-inc/e2e/pull/2686))

- Share observation tree projection from `@e2e-dev/dom` across `@e2e-dev/web` and `@e2e-dev/bidi` (no public API or behavior change). ([#2691](https://github.com/e2e-inc/e2e/pull/2691))

- Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` and `bidi()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`). ([#2719](https://github.com/e2e-inc/e2e/pull/2719))
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - Fix `bidi()` role queries matching `aria-hidden` nodes and missing label-drawn checkboxes/radios.
  - `@e2e-dev/electron` and `@e2e-dev/bidi` now require `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- Fix `file:` app observations reading child frames that navigated away from blank/`srcdoc` or reporting a stale local file location. ([#2746](https://github.com/e2e-inc/e2e/pull/2746))
