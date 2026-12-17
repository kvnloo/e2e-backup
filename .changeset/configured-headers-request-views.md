---
'@e2e-dev/web': patch
---

Fix `route.request` and `context.waitForRequest()` on Chromium leaving out the `web({ app: { headers } })` a request carries, while `waitForResponse()` showed them. All three views now list the configured headers, as Playwright's `extraHTTPHeaders` do.
