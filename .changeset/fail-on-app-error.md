---
'@e2e-dev/core': patch
'e2e': patch
---

Add `failOnAppError`, off by default, in the config, on a target, and in test and `describe` options, the innermost winning. With it on, a test that passed otherwise fails with `APP_ERROR` when the app threw an error nothing caught during it, in its own context or one it made with `context.create()`. On a target whose session reports no errors, such a test fails with `UNSUPPORTED_CAPABILITY`. `e2e mcp`'s `open_session { test }` applies it too.
