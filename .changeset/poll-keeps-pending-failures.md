---
'e2e': patch
---

Fix `expect.poll` and `toPass` passing a test after an unhandled dialog or a failing `onDialog` handler.

A step in the read or block that fails with such an error now ends the poll and fails the test with that error, as it does outside a poll.
