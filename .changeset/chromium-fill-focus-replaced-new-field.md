---
'@e2e-dev/web': patch
---

Fix `locator.fill()` and `locator.clear()` in Chromium failing with `LOCATOR_NOT_FOUND` when a focus handler replaces the field with a new one that the locator does not match. The action now fills the field that has focus, as in Playwright.
