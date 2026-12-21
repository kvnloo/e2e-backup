---
'@e2e-dev/web': patch
---

Fix `click()`, `hover()`, `dragTo()`, and the other pointer actions on Chromium failing with `ACTION_FAILED` ("another element would receive the click") on an element narrower than one pixel that covers no whole-pixel coordinate, such as a thin bar in a dense SVG chart. The pointer now aims at the element's own fractional centre, in the page and in frames, as Playwright does.
