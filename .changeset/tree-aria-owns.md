---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `screen.tree()` dropping an element that holds its items through `aria-owns`, such as a `role="tree"` whose items a virtualized list renders elsewhere, and listing those items at the document root. The tree now lists each owned element under its owner, as Chromium's accessibility tree and Playwright's `ariaSnapshot()` do.
