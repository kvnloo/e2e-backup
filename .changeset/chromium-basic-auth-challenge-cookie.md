---
'@e2e-dev/web': patch
---

Fix `route.fetch()` on Chromium with `app.basicAuth` dropping the cookies a `401` challenge sets. The cookies are now stored in the browser and sent on the authenticated retry, as in Playwright.
