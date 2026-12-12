---
'@e2e-dev/web': minor
'@e2e-dev/bidi': minor
---

**Breaking:** Move tab navigation from `context` to `screen`. Open the first tab with `app.open()` or `screen.navigate(url)`. The base URL stays on `app.baseUrl`.

`app.open()` activates an open first tab without changing its URL. Use `screen.navigate('/')` to go home. `app.open({ restart: true })` replaces all tabs in the same browser context. `app.close()` closes every tab and keeps the browser context. Replace the removed `expect(context)` matchers `toHaveURL`, `toHaveTitle`, and `toHaveClass` with `expect(screen)` to check that screen's tab.

#### Migration

```diff
- test('lists drafts', async ({ context }) => {
-   await context.goto('/drafts');
+ test('lists drafts', async ({ screen }) => {
+   await screen.navigate('/drafts');
  });
```

`screen.navigate(url, { timeout })` waits for load. Only the deprecated web `browser.goto()` accepts `waitUntil`. Open the app before calling `context.newScreen(url?)`.
