---
'@e2e-dev/web': patch
---

Fix `context.waitForRequest()` and `waitForResponse().request` on Chromium reporting the page's original body and headers for a redirect that replays `route.continue({ postData, headers })` overrides, such as a `307`. They now show what the redirect sent.
