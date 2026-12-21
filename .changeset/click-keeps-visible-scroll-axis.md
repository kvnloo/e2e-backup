---
"@e2e-dev/web": patch
---

Fix `click()`, `hover()`, and `tap()` on Chromium scrolling a pane sideways when the element was only above or below the visible part. They now scroll only along the axis where the element is not fully in view, as Playwright does.
