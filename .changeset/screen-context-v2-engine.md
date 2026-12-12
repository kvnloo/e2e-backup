---
'@e2e-dev/core': minor
---

**Breaking:** Open the app before running a screen step. Use `appOpen` for custom launches and mark navigation steps with `opens: true`.

#### Migration

If your engine adds navigation through `extend().screen`, mark that step with `opens: true`. A successful step leaves the app open. Screen reads before an open fail with `APP_NOT_OPEN`.

```diff
  screen: (_screen, _info, step) => ({
-   navigate: step({ name: 'screen.navigate' }, run),
+   navigate: step({ name: 'screen.navigate', opens: true }, run),
  }),
```

A handle with neither `navigate` nor `restart` has no way to open its app, so every screen call on it fails with `APP_NOT_OPEN`: add one, or an `appOpen` hook.

If your app can quit on its own, report `{ type: 'appClosed', reason }` through `onEvent` when it exits. Screen reads then fail with `APP_NOT_OPEN` until the next open.

A step's `timeout` may be `'lifecycle'`, the budget of an open. `keyLabel(key)` labels a `press` step as core's `screen.keyboard.press` does.
