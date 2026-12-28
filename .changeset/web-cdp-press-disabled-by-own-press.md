---
'@e2e-dev/web': patch
---

Fix `locator.click()` and `locator.dblclick()` on Chromium pressing a button again and again, then failing with "it is disabled", when the page's own `pointerdown` handler disables the button for the press, such as a double-submit guard. The button is now pressed once and the action succeeds, as in Playwright.
