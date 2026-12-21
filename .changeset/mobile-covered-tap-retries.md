---
'@e2e-dev/mobile': patch
---

Fix test locator actions like `tap()` and `fill()` failing right away with `ACTION_FAILED` when a sliding screen, closing drawer, or soft keyboard briefly covers the target. Test actions now wait for the cover to clear within the action's timeout, and fail with `ACTION_FAILED` if the target stays covered. Live and cached agent actions still fail right away.
