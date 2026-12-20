---
'@e2e-dev/web': patch
---

Fix `locator.scrollUntilVisible()` and `locator.swipe()` on Chromium scrolling a scrollable pane inside the locator's element when that pane covers the element's center. The wheel now goes to a point of the element where it scrolls the element itself.
