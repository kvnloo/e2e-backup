---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix the first locator read or observation on Chromium taking seconds, or timing out, on a page with thousands of `content-visibility: auto` rows or closed `<details>` elements. `getByRole('button').count()` on 8,000 such rows drops from about 13 s to 0.3 s, so a `tap()` on the last row no longer times out.
