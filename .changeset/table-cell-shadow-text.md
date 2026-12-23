---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` on an element that contains an open shadow root adding a space after a `display: table-cell` or `table-row` child. `<span style="display: table-cell">$1800</span>/mo` now reads `$1800/mo`, and cells and rows are separated as `innerText` separates them.
