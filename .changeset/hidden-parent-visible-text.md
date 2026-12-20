---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `textContent()`, `toHaveText`, and `toContainText` on a `visibility: hidden` element reading its hidden text beside a child that sets `visibility: visible`. `<div style="visibility:hidden">$3150 <span style="visibility:visible">Pending</span></div>` now reads `Pending`, as `innerText` does.
