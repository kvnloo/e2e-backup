---
'@e2e-dev/web': patch
---

Fix `context.clock` on Chromium holding back timers that come due together while the clock runs in real time, such as after `install()` or `setFixedTime()`. A page with 250 timers due at once delayed a later 100 ms timer by about a second; every due timer now fires without a 4 ms gap between them, as with Playwright's clock.
