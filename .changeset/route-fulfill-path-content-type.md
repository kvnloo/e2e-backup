---
'@e2e-dev/web': patch
---

Fix the `Content-Type` that `route.fulfill({ path })` sets on Chromium to match Playwright. For example, `.js` and `.mjs` files are now `application/javascript`, `.ts` files are `application/typescript`, and extensions that Playwright does not know, such as `.ico` and `.xlsx`, are `application/octet-stream`.
