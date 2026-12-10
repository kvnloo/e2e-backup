---
'e2e': patch
---

`test.skip()` or `test.fixme()` called from an `afterEach` hook or a fixture teardown now fails the attempt with `INVALID_ARGUMENT`, naming the call and the phase. It used to fail as `ERROR: [object Object]`, because the skip signal reached the failure recorder unclassified.
