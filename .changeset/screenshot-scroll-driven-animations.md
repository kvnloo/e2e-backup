---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix screenshots on Chromium drawing CSS scroll-driven animations (`animation-timeline: scroll()` or `view()`) without their scroll progress. `screen.screenshot()`, `locator.screenshot()`, and `toHaveScreenshot()` now show a reading-progress bar or a `view()` fade-in as the page shows it.
