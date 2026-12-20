---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `screen.tree()` listing a web component's slotted content beside its shadow root instead of where the slot renders it. A dialog drawn in a shadow root now holds the body and buttons slotted into it, as Chromium's accessibility tree and Playwright's `ariaSnapshot()` show them, and a light child no slot takes is left out.
