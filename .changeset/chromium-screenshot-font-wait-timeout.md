---
'@e2e-dev/web': patch
---

Fix `screenshot()` and `toHaveScreenshot()` on Chromium capturing fallback text when a web font loaded after half of the timeout, or after 5 seconds. The capture now waits for the page's fonts for the whole timeout, as Playwright does, and times out if they are still loading.
