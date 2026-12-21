---
'@e2e-dev/mobile': patch
---

Fix actions in a test, such as `tap()` and `fill()`, failing right away with `ACTION_FAILED` when a sliding screen, closing drawer, or soft keyboard briefly covers a control. They now keep trying until the cover clears, so a control that stays covered fails with `ACTION_FAILED` after the action's timeout instead of right away.
