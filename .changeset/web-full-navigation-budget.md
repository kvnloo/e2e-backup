---
'@e2e-dev/web': patch
---

Fix `screen.navigate()`, `screen.reload()`, `screen.back()`, `screen.forward()`, and `screen.waitForURL()` in Chromium giving up up to 250 ms before their timeout. A page that loads, or a URL that matches, inside the timeout no longer fails the step.
