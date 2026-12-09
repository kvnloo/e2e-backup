---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Add `failOnAppError`, off by default, in the config, on a target, and in test and `describe` options, the innermost winning. With it on, a test that passed otherwise fails with `APP_ERROR` when the app threw an error nothing caught during it, in its own context or one it made with `context.create()`. The message counts every error, the ones dropped before the attempt read them too, and quotes the first three, secrets redacted. A run, or an `e2e mcp` `open_session {test}`, that turns it on for a target whose engine reports no errors stops with `UNSUPPORTED_CAPABILITY` before any test starts. The web and Electron engines hold uncaught errors apart from console messages while a new tab or window waits to join, so a burst of messages no longer pushes an error out.
