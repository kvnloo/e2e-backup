---
'@e2e-dev/web': patch
---

Fix `screen.navigate()` with `waitUntil: 'networkidle'` on Chromium timing out when only the URL hash changes and a request is still open. If the page already reached network idle, the navigation now completes at once, as in Playwright.
