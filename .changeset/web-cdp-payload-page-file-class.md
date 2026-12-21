---
'@e2e-dev/web': patch
---

Fix `locator.setInputFiles()` with a file from memory failing with `ACTION_FAILED` on Chromium when the page declares its own top-level `File` or `DataTransfer` class. The upload now uses the browser's own classes, as it does with Playwright.
