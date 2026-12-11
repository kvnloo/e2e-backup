---
'@e2e-dev/core': minor
---

**Breaking:** Open the app before running a screen step. Use `appOpen` for custom launches and mark navigation steps with `opens: true`.

`extend()` returns only `context`, `metadata`, `app`, `appOpen`, `screen`, `keyboard`, `agentTools`, and `aliases`, and refuses any other key. A step built with `opens: true` marks the app open when it resolves; every other screen step fails with `APP_NOT_OPEN` before that.

```diff
  screen: (_screen, _info, step) => ({
-   navigate: step({ name: 'screen.navigate' }, run),
+   navigate: step({ name: 'screen.navigate', opens: true }, run),
  }),
```

A handle with neither `navigate` nor `restart` has no way to open its app, so every screen call on it fails with `APP_NOT_OPEN`: add one, or an `appOpen` hook.

A step's `timeout` may be `'lifecycle'`, the budget of an open. `keyLabel(key)` labels a `press` step as core's `screen.keyboard.press` does.
