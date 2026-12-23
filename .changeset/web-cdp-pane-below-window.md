---
'@e2e-dev/web': patch
---

Fix `locator.click()` and other pointer actions failing with "it is outside the viewport" on Chromium when the target is visible in a scrolling pane but below the edge of the window. The engine now retries with other scroll alignments, as Playwright does, so the pane scrolls the target into the window.
