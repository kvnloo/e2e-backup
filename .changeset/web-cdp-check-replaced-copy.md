---
'@e2e-dev/web': patch
---

Fix `check()` and `uncheck()` on Chromium passing when the app cancels the click and renders an unchanged copy of the control in its place. The action now reads the control its locator matches after the click and fails with `ACTION_FAILED` when that control never reaches the wanted state, unless the replaced box reported its change.
