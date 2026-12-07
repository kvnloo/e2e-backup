# @e2e-dev/dom

## 0.0.1

### Patch Changes

- [#2690](https://github.com/e2e-inc/e2e/pull/2690) [`d7091af`](https://github.com/e2e-inc/e2e/commit/d7091af2878c8562d5c416ff85b7bbd47126910f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The reader takes a `registry` option for an engine with no element handles, and an `all` mode that lists every element. `@e2e-dev/bidi` reads with it.

- [#2692](https://github.com/e2e-inc/e2e/pull/2692) [`8a91324`](https://github.com/e2e-inc/e2e/commit/8a9132469505fa27e35c905da2b6de782de59086) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `@e2e-dev/electron` masks a screenshot with the implementation in `@e2e-dev/dom`, which it now depends on at an exact version and shares with `@e2e-dev/bidi`. A masked screenshot on an `electron()` target hides the text caret inside a shadow root that resets inherited styles.

- [#2686](https://github.com/e2e-inc/e2e/pull/2686) [`2543b90`](https://github.com/e2e-inc/e2e/commit/2543b901b78afddd79fbb7fff7273b44302fd062) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `@e2e-dev/web` reads a page with `@e2e-dev/dom`, a new package it depends on at an exact version. The package is internal to the browser engines; nothing a test or a config uses changes.

- [#2691](https://github.com/e2e-inc/e2e/pull/2691) [`52dd889`](https://github.com/e2e-inc/e2e/commit/52dd889f73080f7f5f004490d44903b7ce3de193) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `@e2e-dev/web` builds an observation's tree with the implementation in `@e2e-dev/dom`, which `@e2e-dev/bidi` shares. Nothing a test or a config uses changes.
