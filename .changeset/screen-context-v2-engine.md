---
'@e2e-dev/core': minor
---

**Breaking:** Remove `EngineSessionHandle.autoLaunch` and the `navigate` and `launch` extension hooks; build `app.open` with the new `appOpen` hook and `screen.navigate` in `extend().screen`.

`extend()` returns only `context`, `metadata`, `app`, `appOpen`, `screen`, `keyboard`, `agentTools`, and `aliases`, and refuses any other key. A step built with `opens: true` marks the app open when it resolves; every other screen step fails with `APP_NOT_OPEN` before that.

```diff
  extend: (step) => ({
-   navigate: (info) => step({ name: 'screen.navigate' }, run),
+   screen: () => ({ navigate: step({ name: 'screen.navigate', opens: true }, run) }),
+   appOpen: step({ name: 'app.open', opens: true, timeout: 'lifecycle' }, open),
  }),
```

A handle with neither `navigate` nor `restart` has no way to open its app, so every screen call on it fails with `APP_NOT_OPEN`: add one, or an `appOpen` hook.

A step's `timeout` may be `'lifecycle'`, the budget of an open. `keyLabel(key)` labels a `press` step as core's `screen.keyboard.press` does.
