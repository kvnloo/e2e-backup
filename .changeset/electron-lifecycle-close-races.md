---
'@e2e-dev/electron': patch
---

Fix `EPERM` when disposing a context on Windows, and `app.open()` returning on an app that was still quitting.

A click, tap, or key press sent to a window that just closed while the app stays open now fails with `ACTION_FAILED` instead of `APP_NOT_OPEN`.
