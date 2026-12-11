---
'@e2e-dev/electron': patch
---

`app.clearState()` on a closed context fails with `INVALID_STATE` and no longer recreates the context's deleted user-data directory.
