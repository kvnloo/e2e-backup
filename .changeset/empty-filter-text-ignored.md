---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `filter({ hasNotText: '' })` removing every match. An empty `hasText` or `hasNotText` is now ignored, as in Playwright.
