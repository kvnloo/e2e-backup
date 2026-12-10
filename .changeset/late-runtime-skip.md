---
'e2e': patch
---

`test.skip()` or `test.fixme()` called from an `afterEach` hook or a test-scoped fixture teardown now fails the attempt with `INVALID_ARGUMENT`, naming the call and the phase. It used to fail as `ERROR: [object Object]`, because the skip signal reached the failure recorder unclassified. A test that already skipped stays skipped: a second call in its teardown agrees with the verdict and records nothing, unless a teardown before it already failed. A skip left as an unhandled rejection is reported too.
