---
"@e2e-dev/web": patch
---

Fix `screen.evaluate()` on Chromium copying an object its argument reaches more than once, so `screen.evaluate((s) => s.stores.indexOf(s.selected), { stores: [store], selected: store })` returned `-1`. The page now gets one object for each object in the argument, as on Firefox and WebKit.
