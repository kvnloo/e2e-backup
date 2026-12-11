---
'@e2e-dev/electron': minor
---

**Breaking:** Launch the app with `app.open({ launchArguments, env, cwd })` and move `evaluate`, `userDataDir`, and `menu` from `context` to `app`.

`app.open()` launches the app when it is not running; launch options while it runs fail with `INVALID_ARGUMENT` unless you pass `restart: true`. `screen.navigate()` and `screen.back()` are gone: Electron opens no URL.

```diff
  test('remembers the window', async ({ app, screen }) => {
-   await context.restart({ launchArguments: ['--dev'] });
-   const version = await context.evaluate(({ app }) => app.getVersion());
+   await app.open({ launchArguments: ['--dev'] });
+   const version = await app.evaluate(({ app }) => app.getVersion());
  });
```

`expect(screen).toHaveURL()` and `toHaveTitle()` check the screen's own window. The deprecated `electron` fixture keeps `launch()`, `keyboard`, and `mouse`.
