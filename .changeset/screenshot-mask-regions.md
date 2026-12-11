---
'@e2e-dev/core': patch
'e2e': patch
---

`toHaveScreenshot` takes `maskRegions`, rectangles painted over in `maskColor` beside the `mask` locators' boxes, for content no locator reaches, such as part of a canvas. A region is measured the way `clip` is, from the viewport's top-left corner or the page's with `fullPage`, so it masks the same spot whether the call keeps a clip, a locator's box, or the whole screen.
