---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `locator.boundingBox()` on the web for an SVG shape with a percentage `stroke-width` in an `<svg>` that CSS resizes: the stroke was sized from the `width` and `height` attributes, so it came out too thin. The stroke is now sized from the CSS size of the `<svg>`, as in Playwright.
