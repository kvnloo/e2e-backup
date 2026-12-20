---
'e2e': patch
'@e2e-dev/core': patch
---

Add the engine's reason to `LOCATOR_NOT_FOUND: node became stale` when a locator times out while the engine keeps asking to read again, such as `node became stale (the window has no document yet)`.
