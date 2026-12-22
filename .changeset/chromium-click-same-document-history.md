---
'@e2e-dev/web': patch
---

Fix `click()` on Chromium timing out when its handler calls `history.back()` to a same-document entry, or when a Navigation API router intercepts the navigation, while the page still loads a resource. The click now resolves once the URL changes, as in Playwright, instead of waiting for the page or the router's handler to finish loading.
