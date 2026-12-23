---
'@e2e-dev/web': patch
---

Fix Chromium `click()` and `hover()` on a target below the viewport also scrolling its smooth-scrolling list when the target already fits in the list. Only the page scrolls now, as in Playwright.
