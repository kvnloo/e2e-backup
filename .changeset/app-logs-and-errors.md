---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
---

Add `app.logs` and `app.errors`: the app's console entries and uncaught errors during the attempt, as a `LogStream<T>` with `snapshot()` and `watch()`, redacted with the attempt's secrets. `@e2e-dev/web` reports them for every tab. An engine's session handle declares `logs` and `errors` to opt in, and reports them as `console` and `pageError` events, which now carry `location`, `error`, `traceOnly`, and the `debug` level.
