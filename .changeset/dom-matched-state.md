---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `getByRole()` filtering by a surrounding control's disabled or checked state instead of the matched element's state. `inputValue()` now reads a nested widget's own value, such as a meter inside a radio.
