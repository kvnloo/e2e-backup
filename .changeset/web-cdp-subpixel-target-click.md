---
'@e2e-dev/web': patch
---

Fix `click()`, `hover()`, and the other pointer actions on Chromium failing with `ACTION_FAILED` ("another element would receive the click") on an element in the top frame that is narrower than one pixel and covers no whole-pixel coordinate, such as a thin bar in a dense SVG chart. The pointer now aims at the element's own fractional centre, as Playwright does. Inside an iframe, such an element still fails.
