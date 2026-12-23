---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `getByRole('table', { name })`, `role=table[name=...]`, and `toHaveAccessibleName()` so a `<table>` with an empty `<caption>` has an empty name, not the name from its `title` attribute, as in Playwright.
