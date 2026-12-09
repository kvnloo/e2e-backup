---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

Add cross-platform `app.logs` and `app.errors`, plus per-tab/window `screen.logs` and `screen.errors` on `WindowScreen`, backed by `LogStream<T>` (`snapshot()`, `watch()`, and `subscribe(listener, { signal })`) with secret redaction and retained history on `@e2e-dev/web`, `@e2e-dev/bidi`, and `@e2e-dev/electron`. Engines declare `logs` and `errors` on `Engine` and `EngineManifest` to opt in.
