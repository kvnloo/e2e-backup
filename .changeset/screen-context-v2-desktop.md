---
'@e2e-dev/desktop': minor
---

**Breaking:** Launch the app with `app.open()` before the first screen call; `app.open({ restart: true })` relaunches it and `app.close()` replaces the deprecated `desktop.closeApp()`.

```diff
- test('adds two numbers', async ({ screen }) => {
+ test('adds two numbers', async ({ app, screen }) => {
+   await app.open();
    await screen.getByRole('button', '7').tap();
  });
```

`screen.keyboard` replaces the deprecated `desktop.keyboard`, which now refuses a `Secret` with `POLICY_DENIED`. `context.create()` throws: a desktop worker drives one context.
