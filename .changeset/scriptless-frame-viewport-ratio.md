---
'@e2e-dev/web': patch
---

Fix `toBeInViewport()` on Chromium for an element in an iframe sandboxed without `allow-scripts`, which ignored clipping by the top-level viewport and read a half-visible button as fully in view. The ratio now counts every viewport the element is in, as in Playwright.
