---
'e2e': patch
---

Fix `expect.poll`, `toPass`, and `resolves` or `rejects` passing a test after an unhandled dialog or a failing `onDialog` handler.

A step that fails with such an error now fails the test with that error, as it does outside these matchers.
