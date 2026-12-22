---
'@e2e-dev/web': patch
---

Fix mouse input from `tap()`, `click()`, `hover()`, and `longPress()` on Chromium passing without reaching an element in a cross-site iframe that had only just loaded. These actions now wait until the iframe receives the mouse, and fail with an `ACTION_FAILED` error if it never does.
