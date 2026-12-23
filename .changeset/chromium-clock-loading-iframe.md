---
'@e2e-dev/web': patch
---

Fix `context.clock` calls on Chromium timing out on a page with a `loading="lazy"` iframe that has not loaded, and `runFor()` and `fastForward()` advancing a still-loading iframe twice. A clock call now skips a frame without a document, which picks up the clock when its document starts, as in Playwright.
