---
'@e2e-dev/web': patch
---

Fix `click()` and other actions on Chromium scrolling a smooth-scrolling pane to the wrong position when the target is a `position: fixed` element that a transformed ancestor clips. The engine now centers the target in the pane, which matches Playwright.
