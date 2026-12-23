---
'@e2e-dev/web': patch
---

Fix `locator.blur()` on Chromium running the page's `blur` handler without user activation, so a handler that calls `showPicker()` or `window.open()` works as it does in Playwright.
