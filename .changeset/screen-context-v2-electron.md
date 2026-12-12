---
'@e2e-dev/electron': minor
---

**Breaking:** Remove the `electron` fixture, `expect(context)` window matchers, and the `Electron`, `ElectronWindow`, `WindowMatcher`, and `ElectronLaunchOptions` types.

#### Migration

Replace `context.launch()` or `electron.launch()` with `app.open()`. Use `ElectronAppOpenOptions` for launch options, `app.evaluate()` for the main process, `app.menu`, and `app.userDataDir`. Register dialogs and wait for downloads on `context`.

```diff
- test('opens settings', async ({ electron }) => {
-   await electron.launch({ launchArguments: ['--dev'] });
-   await electron.waitForWindow(() => electron.locator('#settings').tap());
-   await expect(electron).toHaveTitle('Settings');
+ test('opens settings', async ({ app, context, screen }) => {
+   await app.open({ launchArguments: ['--dev'] });
+   const settings = await context.waitForScreen(() => screen.locator('#settings').tap());
+   await expect(settings).toHaveTitle('Settings');
  });
```

Use `context.screens()` and `context.waitForScreen()` for window lookup. Each screen has its own `keyboard`, `mouse`, `evaluate()`, and `waitForURL()`. Call `activate()` to switch the agent to that window. On Electron, `screen.navigate()` and `screen.back()` reject with `UNSUPPORTED_CAPABILITY`.
