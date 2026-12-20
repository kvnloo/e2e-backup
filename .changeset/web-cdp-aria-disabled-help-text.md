---
'@e2e-dev/web': patch
---

Fix `click()` and `tap()` on Chromium refusing plain text inside an `aria-disabled="true"` group as disabled while `toBeEnabled()` passes on it. As in `toBeEnabled()`, an inherited `aria-disabled` now disables only the widgets below it, and text inside a button or check control still counts as part of that control.
