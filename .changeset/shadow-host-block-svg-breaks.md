---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `textContent()`, `toHaveText`, and `toContainText` running the labels on both sides of a `display: block` SVG together when the element contains an open shadow root. `Urgent<svg style="display: block"></svg>High` now reads `Urgent High`, as Playwright's `innerText()` does.
