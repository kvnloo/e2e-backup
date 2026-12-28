---
'@e2e-dev/dom': patch
'@e2e-dev/electron': patch
'@e2e-dev/web': patch
---

Fix `getByRole()` and `toHaveAccessibleName()`, and raw `role=...[name=...]` selectors on Chromium, dropping the text of a nested element that lists itself in its own `aria-labelledby`. A menu item that holds `<a id="action" aria-labelledby="action file">Download</a>` is now named "Download Report", not "Report", as in Playwright.
