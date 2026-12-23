---
'@e2e-dev/web': patch
---

Fix `performance.mark()` and `performance.measure()` on Chromium using real time while `context.clock` is installed, so a countdown that starts from a mark ran off by the real time the page was open. Their times now follow the fake clock, like `performance.now()`.
