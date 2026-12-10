---
'@e2e-dev/electron': patch
---

Report the app's console and uncaught errors to `app.logs`, `app.errors`, `screen.logs`, and `screen.errors`. Each window's console messages and uncaught errors name that window, the main process's console lines reach `app.logs` with a `[main] ` prefix, and a crashed renderer adds a `Crash` error. Chromium's own messages, dialogs, and the engine's notices stay in the trace.
