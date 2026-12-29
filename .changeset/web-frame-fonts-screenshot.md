---
'@e2e-dev/web': patch
---

Fix `toHaveScreenshot()` and `screen.screenshot()` on Chromium capturing an iframe before its web fonts loaded, which stored baselines with the iframe's text missing.
