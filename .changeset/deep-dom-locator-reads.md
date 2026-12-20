---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `tap()`, `toBeVisible()` and other locator reads failing with `EVALUATE_FAILED` (`RangeError: Maximum call stack size exceeded`) on a page whose DOM is nested about 1,500 levels deep, which Chromium still renders.
