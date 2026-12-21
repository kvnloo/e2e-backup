---
'@e2e-dev/mobile': patch
---

Fix actions in a test, such as `tap()` and `fill()`, failing right away with `ACTION_FAILED` when a sliding screen, closing drawer, or soft keyboard briefly covers a control. The action now waits for the cover to go, up to its timeout, and a control still covered then fails with `ACTION_FAILED` instead of right away.
