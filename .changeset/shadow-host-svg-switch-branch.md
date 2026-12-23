---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `textContent()`, `toHaveText`, and `toContainText` reading the branches of an SVG `<switch>` that the browser does not render when the element contains an open shadow root. A `<switch>` with a French and an English `<text>` now reads only the English one in an English browser, as Playwright's `innerText()` does.
