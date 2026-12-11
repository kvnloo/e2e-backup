---
'@e2e-dev/desktop': patch
---

Honor the caller's timeout when disposing a desktop handle. Clipboard restoration can use up to half the cleanup budget, leaving time to quit the app.
