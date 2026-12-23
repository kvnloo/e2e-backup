---
'@e2e-dev/web': patch
---

Fix `click()` and other actions on Chromium scrolling a target in a smooth-scrolling pane only to the edge of the pane's `scroll-padding` when the target was hidden under that padding. The target now scrolls to the center of the padded area, as in Playwright.
