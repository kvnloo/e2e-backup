---
"@e2e-dev/web": patch
---

Fix `dragTo()` on Chromium clicking the source element when it fails because the drop target is covered. A failed drag now releases the pointer without a click.
