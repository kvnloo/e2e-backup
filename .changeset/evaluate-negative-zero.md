---
"@e2e-dev/web": patch
---

Fix `screen.evaluate()` turning `-0` into `0` in its result on every browser and in its argument on Chromium, so `screen.evaluate(() => Math.round(-0.2))` now returns `-0`.
