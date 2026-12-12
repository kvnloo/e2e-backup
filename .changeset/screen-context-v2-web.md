---
'@e2e-dev/web': minor
'@e2e-dev/bidi': minor
---

**Breaking:** Move tab navigation from `context` to `screen`. Open the first tab with `app.open()` or `screen.navigate(url)`. The base URL stays on `app.baseUrl`.

`app.open()` navigates the first tab to `app.url`; `app.open({ restart: true })` recreates the browser context, keeping its cookies and local storage. `app.close()` closes every tab and keeps the browser context. `expect(screen)` checks the screen's own tab.

#### Migration

```diff
- test('lists drafts', async ({ context }) => {
-   await context.goto('/drafts');
+ test('lists drafts', async ({ screen }) => {
+   await screen.navigate('/drafts');
  });
```

Navigation lives on `screen`: `screen.navigate(url, { waitUntil })` in place of `context.goto()`, plus `screen.back()`, `screen.reload()`, `screen.forward()`, `screen.keyboard`, and `screen.mouse`. `context.newScreen(url?)` opens a tab at a URL.
