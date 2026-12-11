---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/bidi': patch
'@e2e-dev/mobile': minor
'@e2e-dev/electron': minor
'@e2e-dev/desktop': minor
---

**Breaking:** `screen` drives the whole screen and `context` holds what the client keeps, so the `app` fixture is no longer needed. `app` still works as a deprecated alias that forwards to the new members:

| Before | After |
| --- | --- |
| `app.open(path)` | `screen.navigate(path)` |
| `app.back()` | `screen.back()` |
| `app.screenshot()` | `screen.screenshot()` |
| `app.startRecording()`, `app.stopRecording()` | `screen.startRecording()`, `screen.stopRecording()` |
| `app.restart()` | `context.restart()` |
| `app.clearState()` | `context.storage.clear()` |
| `app.baseUrl` | `context.baseUrl` |

```ts
// Before
test('saves a draft', async ({ app, screen }) => {
  await app.open('/drafts');
  await screen.getByRole('button', 'Save').tap();
});

// After
test('saves a draft', async ({ screen }) => {
  await screen.navigate('/drafts');
  await screen.getByRole('button', 'Save').tap();
});
```

`screen.keyboard.type()` and `screen.keyboard.press()` refuse a `Secret` with `POLICY_DENIED`, as a rejected promise, on every engine. On web, bidi, and Electron it sends keystrokes straight to whatever holds focus, with no check that a field does.

`screen.startRecording()` and `screen.stopRecording()` record the whole session, not one screen.

Apps launch when a test first needs them. On mobile, Electron, and the desktop, the app launches before the first call that reads or acts on the screen, so a test no longer starts with `app.open()`. The launch runs on the launch timeout, so it spends none of that call's own timeout, an agent step's included. A test whose body, hooks, and fixtures destructure none of `screen`, `agent`, `context`, `app`, or `session`, such as an API test on `request`, launches no browser, device, or app at all, and its report records no engine environment facts. A target none of whose tests launch prepares nothing either: no browser download, no device lease. A test that restores a saved `session`, runs in a serial group or in stepping mode, or belongs to a setup project still launches.

`context.storage.get()` reads the context's persisted storage (cookies and local storage on a browser) as one `Blob`, `context.storage.set(blob)` restores it, and `context.storage.clear()` clears it and relaunches the app. The same `Blob` object passed on in the same process carries the secrets of the context that read it, so a value the restored app shows stays redacted. It also carries the engine, its version, and the app that read it, and when the storage expires: restoring it into another engine, engine version, or app fails with `SESSION_MISMATCH`, and past its expiry with `SESSION_EXPIRED`. A copy (`blob.slice()`, `new Blob([blob])`) or bytes reloaded from disk carry none of the three, so configure the secrets on the restoring context if the app echoes them. A context `context.create()` made ends with `dispose()` or `await using`.

The navigation, keyboard, and mouse members this release moved onto `context` live on `screen` instead, so they act on that screen whichever one is active:

- Web and bidi: `screen.navigate(url, { waitUntil })` in place of `context.goto()`, and `screen.reload()`, `screen.back()`, `screen.forward()`, `screen.keyboard` (the browser's own, with `down` and `up`, and `insertText` on web), and `screen.mouse`. On web, `screen.keyboard.press()` takes every Playwright key name, such as `Digit5` and `NumpadEnter`, and a character no US key types, such as `ł`, on Chromium. `context.newScreen(url?)` opens a tab at a URL.
- Mobile: `screen.locator(selector)`, `screen.keyboard.type()` and `press()`, `screen.keyboard.dismiss()`, and `screen.keyboard.isShown()` in place of the deprecated `device.locator()`, `device.keyboard`, `device.dismissKeyboard()`, and `device.isKeyboardShown()`. `MobileContext` no longer has those four members: `context.locator()`, `context.keyboard`, `context.dismissKeyboard()`, and `context.isKeyboardShown()` are type errors. The deprecated `device` fixture keeps them.
- Electron: `context.restart(options)` in place of `electron.launch(options)` (what `restart` takes is the engine's own, typed as `ElectronLaunchOptions`), and `screen.keyboard` (with `down`, `up`, `insertText`, and `type({ delay })`) and `screen.mouse` for that screen's window. The deprecated `electron` fixture keeps `launch()`, `keyboard`, and `mouse`. `context.evaluate()`, `screen.evaluate()`, `screen.url()`, and the keyboard and mouse launch the app first when the test has not.
- Desktop: `screen.keyboard` in place of the deprecated `desktop.keyboard`, which now refuses a secret with `POLICY_DENIED` as `screen.keyboard` does. `context.create()` throws: a desktop worker drives one context.

`screen.back()` takes the config's `timeout` by default, as `screen.navigate()` does. `screen.navigate()` on desktop and Electron, which open no URL, fails with `UNSUPPORTED_CAPABILITY`.

A download from `context.waitForDownload()` or `context.waitForDownloads()` no longer has `absolutePath`: `path` is the absolute path.

`launch()` from `@e2e-dev/core` returns the first context directly, typed `CoreContext`, with `screen`, `agent`, `storage`, `restart()`, `baseUrl`, `create()` for another context on the same worker, and `dispose()`. Disposing it disposes every context `create()` made, then the engine. `create()` takes `CreateContextOptions`, and `launch({ agents })` an `AgentsConfig`. These are gone, with what replaces them:

| Removed | Use |
| --- | --- |
| `Host`, `Session`, `SessionContext`, `SessionControls`, `SessionMembers`, `CoreFixtures` | `CoreContext` |
| `NewSessionOptions`, `host.newSession()` | `CreateContextOptions`, `context.create()` |
| `session.app`, `session.browser`, `session.device`, `session.electron`, `session.desktop` | `context.screen`, and the engine's members flat on `context` |
| `session.saveState()` | `context.storage.get()` |
| `SessionState`, `SessionStateKeyOptions`, `SessionState.export()`, `SessionState.import()` | `context.storage.get()` and `launch({ storage })` or `create({ storage })`, with no encrypted form: keep the `Blob` as you keep other credentials. Nothing reads an existing `session-state-2` file, and the schema is gone |
| `host.close()`, `session.close()` | `context.dispose()` |
| `host.secret()` | `secrets.get(name)` |
| `CoreAgent`, `UncheckedAgent` | `Agent` |
| `setDefaultTimeout()` | `launch({ timeout })` |
| the `handleSignals` option | your runner's own signal handling |

`launch({ storage })` and `create({ storage })` restore what `context.storage.get()` read; an expired or mismatched `Blob` fails before `launch()` prepares the engine, and one that is no storage the engine wrote fails with `SESSION_INVALID`. `create()` on a disposed context, or once the first context is disposed of, fails with `CANCELLED`. `launch({ timeout })` bounds `screen.navigate()` and the history steps too. `launch({ agents, cache })` configures `context.agent` as `e2e.config.ts` would, and the AI SDK loads on its first call. `createAgent(context)` from `@e2e-dev/core/agent` still makes another agent; `act`'s `cacheKey` is optional, on `ActOptions` (a test's `act` refuses it), both agents are typed as plain `Agent`, and `CachingAgent` and `CachingActOptions` are gone.

Two options are gone from `@e2e-dev/core`:

- `launch({ env })` fails with `INVALID_ARGUMENT`. The config and its secrets resolve against `process.env`: set the variables there before `launch()`, or pass a secret's value through `launch({ secrets })`.
- `act(instruction, { cache: false })` on a `createAgent({ cache })` agent fails with `INVALID_ARGUMENT`. Run a step live on an agent made without `cache`: `createAgent(context, { model })`.

```ts
// Before
await using host = await launch(web(), { app: { url: 'https://shop.example.com' }, secrets: { PASSWORD: process.env.PASSWORD } });
await using session = await host.newSession();
await session.app.open('/login');
await session.screen.getByLabel('Password').fill(host.secret('PASSWORD'));

// After
await using context = await launch(web(), { app: { url: 'https://shop.example.com' }, secrets: { PASSWORD: process.env.PASSWORD } });
await context.screen.navigate('/login');
await context.screen.getByLabel('Password').fill(secrets.get('PASSWORD'));
```

For engine authors: `EngineSessionHandle.autoLaunch(call)` launches the pinned app before the first screen operation, `extend(step, screen)` gets a `ScreenScope` (a screen without `navigate`, `back`, `screenshot`, and recording), an extension's `restart` member takes the options `context.restart(options)` passes, typed through `EngineExtension`'s `RestartOptions` parameter (`context.restart()` takes none without it), an extension's `keyboard(core, info, step)` hook builds each screen's `screen.keyboard` from core's, its `navigate(info, step)` hook builds each screen's `screen.navigate` for options of the engine's own, `extend().screen` members may not take a core name (`keyboard` and `navigate` included), a step built with `launches: true` launches the app first, as a screen operation does, and its `check` refuses bad arguments before that launch. A step's `timeout` may be `'lifecycle'`, the budget of a navigation. `keyLabel(key)` labels a `press` step as core's `screen.keyboard.press` does: a named key or a chord of modifiers and one key as written, anything else (a character, or a word such as `Hunter22`) by its length, so single presses never spell a typed value into the report. The deprecated `desktop.keyboard.press` now labels its keys this way too.
