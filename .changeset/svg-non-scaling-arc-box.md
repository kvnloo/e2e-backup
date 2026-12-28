---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `locator.boundingBox()` on the web for a rotated SVG path with an elliptical arc and `vector-effect: non-scaling-stroke`, which was about 20 pixels off at the top. The box now follows the arc's painted extent, as Playwright's does.
