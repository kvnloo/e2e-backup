---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Open the app explicitly with `app.open()` or `screen.navigate()`: a screen read or action before it, or after `app.close()`, fails with `APP_NOT_OPEN`.

The `app` fixture and `context.app` now share one `App` type. Passing a string to `app.open()` throws `INVALID_ARGUMENT`. The six-month deprecation window in `CONTRIBUTING.md` is waived for the removed `app.*` methods in this release; the released `browser` and `device` fixtures remain deprecated.

#### Migration

| Removed from `App` | Use instead |
| --- | --- |
| `app.open(path)` | `screen.navigate(path)` on web, BiDi, or mobile |
| `app.restart()` | `app.open({ restart: true })` |
| `app.clearState()` | `await context.storage.clear()`, then `await app.open()` |
| `app.back()` | `screen.back()` on web, BiDi, Electron, or mobile |
| `app.screenshot()` | `screen.screenshot()` |
| `app.startRecording()`, `app.stopRecording()` | `screen.startRecording()`, `screen.stopRecording()` |
| `app.baseUrl` | `app.baseUrl` on `WebApp` or `BidiApp` only |

Reports use the new method names. Electron and desktop reject `screen.navigate()` with `UNSUPPORTED_CAPABILITY`. Desktop also rejects `screen.back()`.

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

#### `@e2e-dev/core`

After `launch()`, open the app with `context.app.open()` or navigate on its screen.

```diff
  await using context = await launch(web(), { app: { url } });
- await context.app.open('/login');
+ await context.screen.navigate('/login');
```
