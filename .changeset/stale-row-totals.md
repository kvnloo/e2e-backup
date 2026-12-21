---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` retrying a tap on the wrong row after a list reorders.
When the row label is positional, like "Row 1 of 2", the tap now fails with
`LOCATOR_NOT_FOUND` if buttons are indistinguishable or the original test ID disappears.
