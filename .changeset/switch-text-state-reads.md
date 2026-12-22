---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `isEnabled()`, `isChecked()`, `toBeEnabled()`, `toBeChecked()`, `check()`, and `uncheck()` on text inside a non-button `role="switch"` element acting on the switch. They now act on the text itself, as Playwright does, so `toBeEnabled()` passes on the label text of an `aria-disabled` switch and `check()` on that text fails with "Not a checkbox or radio button".
