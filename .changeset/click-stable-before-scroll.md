---
"@e2e-dev/web": patch
---

Fix `click()`, `hover()`, and `tap()` on Chromium scrolling to an element that is still moving and then acting on it. They now wait for the element to stop moving before they scroll to it, as Playwright does, so an element that keeps moving until it is scrolled into view fails with `ACTION_FAILED` after the timeout.
