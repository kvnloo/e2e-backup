---
'@e2e-dev/web': patch
---

Fix `setInputFiles()` with a file or directory path on Chromium running the input's `change` handler without user activation, so `requestFullscreen()` in an upload handler failed. A path upload now gives the page user activation, as a payload upload does and as in Playwright.
