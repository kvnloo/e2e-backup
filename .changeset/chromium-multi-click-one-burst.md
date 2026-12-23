---
'@e2e-dev/web': patch
---

Fix `dblclick()` and `click({ clickCount })` on Chromium pressing another element when the page re-renders between the presses, for example a gallery that shows a selection bar on the frame after the first press. All presses now reach the page together, so they land on the element that was resolved, as in Playwright.
