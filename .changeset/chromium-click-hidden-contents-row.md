---
'@e2e-dev/web': patch
---

Fix `click()` and other pointer actions on Chromium failing with "it is not visible" on a `display: contents` element with `visibility: hidden` whose child sets `visibility: visible`, which `toBeVisible()` and Playwright treat as visible.
