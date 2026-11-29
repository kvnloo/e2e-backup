---
'@e2e-dev/desktop': patch
---

`desktop.keyboard.press()` and a screenshot on an app that runs on with its last window closed now fail with `ACTION_FAILED` saying the app has no window, instead of `APP_NOT_OPEN` telling you to open an app that is still running.
