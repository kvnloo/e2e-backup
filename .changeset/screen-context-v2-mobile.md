---
'@e2e-dev/mobile': minor
---

**Breaking:** Launch the app with `app.open()` or open a link with `screen.navigate(url)`, and manage the install through `app`.

`app.open({ launchArguments, permissions })` cold-launches the app when it is not running and brings it forward when it is. Launch options while it runs fail with `INVALID_ARGUMENT` unless you pass `restart: true` or call `app.close()` first. `screen.navigate(url)` takes a path against `app.linkBase`, an `http(s)` URL, or a custom scheme, and launches the app on the first call; `file:`, `data:`, `javascript:`, `intent:`, `content:`, and similar schemes are refused.

```diff
  test('opens an order', async ({ app, screen }) => {
-   await device.openLink('shopapp://orders/42');
+   await screen.navigate('/orders/42');
-   await device.installApp(path);
+   await app.install(path);
  });
```

- `app.install()`, `app.uninstall()`, and `app.isInstalled()` replace the deprecated `device.installApp()`, `uninstallApp()`, and `isAppInstalled()`; `app.close()` closes the pinned app. The deprecated `device.openApp()` and `device.closeApp()` still work. `openLink` is removed everywhere.
- `screen.back()`, `screen.locator()`, `screen.keyboard.dismiss()`, and `screen.keyboard.isShown()` replace `device.locator()`, `device.keyboard`, `device.dismissKeyboard()`, and `device.isKeyboardShown()`, which are gone from `context`.
- `context.storage.clear()` leaves the app closed; call `app.open()` to relaunch it.
