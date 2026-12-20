---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `locator.boundingBox()` on the web leaving out the stroke of an SVG shape, so a horizontal `<line>` with a 12-pixel stroke had a height of 0. The box now includes the stroke, as Playwright's does.
