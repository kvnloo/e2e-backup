---
'@e2e-dev/web': minor
'@e2e-dev/bidi': minor
---

**Breaking:** Open the first tab with `app.open()` or `screen.navigate(url)`, and read the base URL from `app.baseUrl`.

`app.open()` navigates the first tab to `app.url`; `app.open({ restart: true })` recreates the browser context, keeping its cookies and local storage. `app.close()` closes every tab and keeps the browser context. `expect(screen)` checks the screen's own tab.

```diff
  test('lists drafts', async ({ app, screen }) => {
-   await app.open('/drafts');
+   await screen.navigate('/drafts');
-   expect(context.baseUrl).toBe('http://localhost:3000/');
+   expect(app.baseUrl).toBe('http://localhost:3000/');
  });
```

Navigation lives on `screen`: `screen.navigate(url, { waitUntil })` in place of `context.goto()`, plus `screen.back()`, `screen.reload()`, `screen.forward()`, `screen.keyboard`, and `screen.mouse`. `context.newScreen(url?)` opens a tab at a URL.
