---
'@e2e-dev/web': patch
---

Fix taps, long presses, and `hover()` landing at the wrong point inside nested cross-site iframes on Chromium when the browser window's scale differs from `deviceScaleFactor`, such as a `--headed` run on a Retina display. With `touchscreen: true`, taps inside a single cross-site iframe missed too.

Headed windows now open at `deviceScaleFactor` (1 by default), so pages look less sharp on high-density displays. Set `deviceScaleFactor: 2` for a sharp window.
