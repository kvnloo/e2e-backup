---
'@e2e-dev/web': patch
---

Fix Chromium taps, clicks, long presses, and `hover()` landing at the wrong point inside nested cross-site iframes during `--headed` runs on high-density displays and full-build headless runs with a non-default `deviceScaleFactor`.

Headed windows on high-density displays now look less sharp unless you set `deviceScaleFactor: 2`. You may need to update `toHaveScreenshot` baselines from headed runs or full-build headless runs where `deviceScaleFactor` is not 1, while default headless baselines stay unchanged.
