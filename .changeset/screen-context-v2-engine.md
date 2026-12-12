---
'@e2e-dev/core': minor
---

**Breaking:** Engines now handle `app.open()` and `app.close()` directly. Replace `EngineSessionHandle.restart` with `openApp` and `closeApp`.

Use `OperationQueue` to serialize operations, `guardKeyboard` to reject secrets, `timeoutOption` to validate timeouts, and `navigationLabel` to omit URL credentials, queries, and fragments from step labels. Import them from `@e2e-dev/core/engine` or `e2e/engine`.

#### Migration

```diff
- restart: (call) => session.relaunch(call),
+ openApp: (options, call) => session.open(options, call),
+ closeApp: (call) => session.quit(call),
```

Launch or foreground the app in `openApp`. With `{ restart: true }`, relaunch it and keep storage. Validate custom options here and type them through `EngineExtension`'s `AppType`.

Check the live tab or process on screen reads and actions. If the app is closed, throw a non-retryable `EngineError` with code `INVALID_STATE` so core reports `APP_NOT_OPEN`.
