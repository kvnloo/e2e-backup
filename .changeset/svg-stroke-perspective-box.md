---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `locator.boundingBox()` on a stroked SVG shape under a CSS perspective transform, which dropped the perspective and reported a smaller box in the wrong place. The box now follows the projected shape, as Playwright's does.
