---
'@e2e-dev/web': patch
---

Fix `locator.click()` and `locator.hover()` failing with "it is still moving" on Chromium for a still inline link or `role="button"` span that starts with an animated child, such as a bouncing arrow or a spinning icon. The stability check now looks at the element's own box, as Playwright does.
