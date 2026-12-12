---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Open the app explicitly with `app.open()` or `screen.navigate()`: a screen read or action before it, or after `app.close()`, fails with `APP_NOT_OPEN`.

`app` is the app under test on every engine: `app.open({ restart, timeout })` opens it (a no-op when it is already open, a fresh launch with `restart: true`) and `app.close()` closes it. `screen` drives the screen, `context` holds what the client keeps. The old `app` members still work as deprecated forwards:

| Before | After |
| --- | --- |
| `app.open(path)` | `screen.navigate(path)` (web, bidi, mobile) |
| `app.back()` | `screen.back()` (web, bidi, mobile) |
| `app.screenshot()` | `screen.screenshot()` |
| `app.startRecording()`, `app.stopRecording()` | `screen.startRecording()`, `screen.stopRecording()` |
| `app.restart()` | `app.open({ restart: true })` |
| `app.clearState()` | `context.storage.clear()`, then `app.open()` |

Reports show `app.open(path)` as `screen.navigate` and `app.restart()` as `app.open`.

#### Migration

```diff
- test('saves a draft', async ({ screen }) => {
-   await screen.getByRole('button', 'Save').tap();
+ test('saves a draft', async ({ app, screen }) => {
+   await app.open();
+   await screen.getByRole('button', 'Save').tap();
  });
```

- **Contexts**: `context.create()` takes an optional `name`; an unnamed one is reported as `context-1`, `context-2`, and so on, skipping names already used in the test.
- **Storage**: a test's `context` has `storage` too. `context.storage.set()` and `clear()` close the app and leave it closed: call `app.open()` after them.
- **Keyboard**: `screen.keyboard.type()` and `press()` refuse a `Secret` with `POLICY_DENIED` on every engine.
- **Downloads**: a download from `context.waitForDownload()` has no `absolutePath`; `path` is absolute.
- Every `Screen` has `navigate()` and `back()`. Electron and desktop reject both with `UNSUPPORTED_CAPABILITY`.

#### `@e2e-dev/core`

After `launch()`, open the app with `app.open()` or `screen.navigate()`. `context.app.open()` takes options, not a path, and has none of the deprecated `app` members.

```diff
  await using context = await launch(web(), { app: { url } });
- await context.app.open('/login');
+ await context.screen.navigate('/login');
```
