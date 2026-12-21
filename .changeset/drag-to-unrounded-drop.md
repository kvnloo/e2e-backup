---
'@e2e-dev/web': patch
---

Fix `dragTo()` on Chromium rounding the drop point to whole pixels. Like Playwright, it now drops at the exact centre of the target, so a list that compares the drop position with the middle of an odd-height row inserts on the same side.
