---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `screen.tree()` leaving out everything inside an inline `<svg>`. The tree now lists the controls, links and text an SVG draws (a map pin with `role="button"`, a chart label) under the SVG's image, where `getByRole()` already found them.
