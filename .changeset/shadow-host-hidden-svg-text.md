---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `textContent()`, `toHaveText`, and `toContainText` adding a space where an SVG holds a `visibility="hidden"` `<text>` when the element contains an open shadow root. `JR<svg><text visibility="hidden">Kyoto</text></svg>12` now reads `JR12`, as Playwright's `innerText()` does.
