---
'@e2e-dev/mobile': patch
---

Fix `tap()`, `fill()`, and other locator actions failing right away with `ACTION_FAILED` when a sliding screen, closing drawer, or soft keyboard briefly covers a node. The action now waits for the cover to go, up to its timeout, and fails with the same `ACTION_FAILED` if the node is still covered.
