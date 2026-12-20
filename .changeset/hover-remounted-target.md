---
'@e2e-dev/web': patch
---

Fix `hover()` on Chromium failing with `ACTION_FAILED` when the app answers the pointer by mounting the element anew under a tooltip. A hover that reached the element now succeeds.
