---
'@e2e-dev/web': patch
---

Fix `context.trackRequests()` on Chromium leaving a request `pending` forever when a navigation cancelled it before its response, so `waitFor()` for a settled request timed out. The request is now recorded as `failed` with `net::ERR_ABORTED`, as in Playwright.
