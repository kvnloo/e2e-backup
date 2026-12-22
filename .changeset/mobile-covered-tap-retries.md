---
'@e2e-dev/mobile': patch
---

Fix locator actions such as `tap()` and `fill()` failing right away with `ACTION_FAILED` when a sliding screen, closing drawer, or soft keyboard briefly covers a node. The action now waits for the cover to go, up to its timeout, and still fails with `ACTION_FAILED` if the cover stays.
