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

#### Migration

```diff
- test('saves a draft', async ({ screen }) => {
-   await screen.getByRole('button', 'Save').tap();
+ test('saves a draft', async ({ app, screen }) => {
+   await app.open();
+   await screen.getByRole('button', 'Save').tap();
  });
```

- **Contexts**: a context from `context.create()` or `launch()` ends with `close()` or `await using`; `dispose()` is gone. `create({ name })` names it in the report (default `context-1`, `context-2`, and so on).
- **Storage**: `context.storage.get()` reads the persisted storage (cookies and local storage on a browser) as one `Blob`, `context.storage.set(blob)` restores it, and `context.storage.clear()` clears it. `set()` and `clear()` leave the app closed. A restored `Blob` from another engine, engine version, or app fails with `SESSION_MISMATCH`, and past its expiry with `SESSION_EXPIRED`.
- **Lazy engines**: a test that destructures none of `screen`, `agent`, `context`, `app`, or `session` (an API test on `request`) launches no browser, device, or app, and a target none of whose tests need one prepares nothing.
- **Keyboard**: `screen.keyboard.type()` and `press()` refuse a `Secret` with `POLICY_DENIED` on every engine.
- **Downloads**: a download from `context.waitForDownload()` has no `absolutePath`; `path` is absolute.
- **Removed**: `context.launch()`, `context.restart()`, and `screen.navigate()` and `screen.back()` on engines that open no URL (Electron, desktop).

#### `@e2e-dev/core`

`launch()` returns the first context, typed `CoreContext`, with `app`, `screen`, `agent`, `storage`, `create()`, and `close()`. Closing it closes every context `create()` made, then the engine.

```diff
- await using host = await launch(web(), { app: { url }, secrets: { PASSWORD } });
- await using session = await host.newSession();
- await session.app.open('/login');
- await session.screen.getByLabel('Password').fill(host.secret('PASSWORD'));
+ await using context = await launch(web(), { app: { url }, secrets: { PASSWORD } });
+ await context.screen.navigate('/login');
+ await context.screen.getByLabel('Password').fill(secrets.get('PASSWORD'));
```

| Removed | Use |
| --- | --- |
| `Host`, `Session`, `SessionContext`, `SessionControls`, `SessionMembers`, `CoreFixtures` | `CoreContext` |
| `NewSessionOptions`, `host.newSession()` | `CreateContextOptions`, `context.create()` |
| `session.app`, `session.browser`, `session.device`, `session.electron`, `session.desktop` | `context.app`, `context.screen`, and the engine's members on `context` |
| `session.saveState()`, `SessionState` | `context.storage.get()`, then `launch({ storage })` or `create({ storage })` |
| `host.close()`, `session.close()` | `context.close()` |
| `host.secret()` | `secrets.get(name)` |
| `CoreAgent`, `UncheckedAgent`, `CachingAgent`, `CachingActOptions` | `Agent`, `ActOptions` |
| `setDefaultTimeout()` | `launch({ timeout })` |
| `launch({ env })`, `handleSignals` | `process.env`, your runner's own signal handling |

`act(instruction, { cache: false })` on a `createAgent({ cache })` agent fails with `INVALID_ARGUMENT`: make the agent without `cache` to run live.
