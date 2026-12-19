---
'@e2e-dev/electron': patch
---

Fix Electron teardown and window-close races on slow machines.

- Disposing a context on Windows no longer fails with `EPERM` after the app quit on its own.
- `app.open()` right after the app started quitting waits for it to exit and opens it again.
- An input to a window that just closed while the app stays open fails with `ACTION_FAILED`, not `APP_NOT_OPEN`.
- A click or key press that closes its own window is no longer reported as possibly committed when the app is slow to confirm the close.
