# @e2e-dev/dom

## 0.0.1

### Patch Changes

- [#2690](https://github.com/e2e-inc/e2e/pull/2690) [`d7091af`](https://github.com/e2e-inc/e2e/commit/d7091af2878c8562d5c416ff85b7bbd47126910f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Add `registry` and `all` options to the internal `@e2e-dev/dom` reader for engines without element handles (`@e2e-dev/bidi`).

- [#2692](https://github.com/e2e-inc/e2e/pull/2692) [`8a91324`](https://github.com/e2e-inc/e2e/commit/8a9132469505fa27e35c905da2b6de782de59086) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Share screenshot masking from `@e2e-dev/dom` in `@e2e-dev/electron` and fix visible text carets inside shadow roots that reset inherited styles.

- [#2686](https://github.com/e2e-inc/e2e/pull/2686) [`2543b90`](https://github.com/e2e-inc/e2e/commit/2543b901b78afddd79fbb7fff7273b44302fd062) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Extract the internal browser in-page reader into `@e2e-dev/dom` for `@e2e-dev/web` (no public API or behavior change).

- [#2691](https://github.com/e2e-inc/e2e/pull/2691) [`52dd889`](https://github.com/e2e-inc/e2e/commit/52dd889f73080f7f5f004490d44903b7ce3de193) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Share observation tree projection from `@e2e-dev/dom` across `@e2e-dev/web` and `@e2e-dev/bidi` (no public API or behavior change).

- [#2719](https://github.com/e2e-inc/e2e/pull/2719) [`137e3a6`](https://github.com/e2e-inc/e2e/commit/137e3a6c042971a4306f9c14c0116118a4602064) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` and `bidi()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`).
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - Fix `bidi()` role queries matching `aria-hidden` nodes and missing label-drawn checkboxes/radios.
  - `@e2e-dev/electron` and `@e2e-dev/bidi` now require `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- [#2746](https://github.com/e2e-inc/e2e/pull/2746) [`9dbe1d5`](https://github.com/e2e-inc/e2e/commit/9dbe1d536536d3f7e2728f219c13764127567d2e) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Fix `file:` app observations reading child frames that navigated away from blank/`srcdoc` or reporting a stale local file location.
