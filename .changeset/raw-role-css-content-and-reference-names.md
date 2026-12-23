---
'@e2e-dev/web': patch
---

Fix the `name` and `description` filters of the `role=` selector in `screen.locator()` on Chromium for CSS generated content and referenced elements. CSS `content` alternative text, a hidden or block `::before`, a hidden `aria-owns` target, the `<label>` of an `aria-describedby` target, and the value of a `<select>` or `<input>` that `aria-labelledby` points to now give the same text as in Playwright.
