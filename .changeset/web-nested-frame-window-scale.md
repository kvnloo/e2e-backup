---
'@e2e-dev/web': patch
---

Fix taps, clicks, long presses, and `hover()` landing at the wrong point inside nested cross-site iframes when `e2e` launches Chromium in a `--headed` run on a high-density display, or runs the full Chromium build headless with a `deviceScaleFactor` other than 1. With `touchscreen: true`, taps inside a single cross-site iframe missed too.

The browser window now opens at `deviceScaleFactor` (1 by default), so headed windows look less sharp on high-density displays unless you set `deviceScaleFactor: 2`. Browsers reached through `connect` or a provider, and `viewport: null` windows that get a size later from `context.setViewport` or from a context sharing the browser, still have the problem.

`toHaveScreenshot` baselines from headed runs, or from full-build headless runs with a `deviceScaleFactor` other than 1, may need an update: cross-site iframes are now laid out at their correct size, and pages at fractional scales draw slightly differently. Baselines from the default headless shell do not change.
