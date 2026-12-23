---
'@e2e-dev/web': patch
---

Fix `tap()` with `touchscreen: true` on Chromium failing with "the click was held back" when the app removes the tapped element in its own `pointerdown` or `pointerup` handler, such as an autocomplete option or a modal backdrop. The tap now passes, as in Playwright.
