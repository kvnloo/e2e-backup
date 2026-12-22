---
'@e2e-dev/web': patch
---

Fix `context.clock` on Chromium leaving `performance.getEntries()`, `getEntriesByName()`, and `getEntriesByType()` native, so a `performance.mark()` start time with a real timestamp was compared with the faked `performance.now()`. These methods now return no entries while the clock is installed, as in Playwright.
