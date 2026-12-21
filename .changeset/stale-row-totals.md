---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` retrying a tap on the wrong row after a list reorders.
If only a label like "Row 1 of 2" distinguishes identical buttons, the tap
now fails with `LOCATOR_NOT_FOUND`.
