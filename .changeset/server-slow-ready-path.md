---
"e2e": patch
---

Fix `server()` failing with `APP_UNREACHABLE` when `readyPath` takes longer than 2 seconds to answer, however long `startupTimeout` is.
