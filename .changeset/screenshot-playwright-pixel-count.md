---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `toHaveScreenshot()` counting different pixels differently from Playwright, so a `threshold`, `maxDiffPixels`, or `maxDiffPixelRatio` tuned for Playwright now gives the same result in e2e. For example, a small color change that Playwright passes at the default `threshold: 0.2` no longer fails.
