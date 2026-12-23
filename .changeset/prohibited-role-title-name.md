---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `toHaveAccessibleName()` reading the `title` of a `<time>`, `<strong>`, `<code>`, `<mark>`, `role="generic"`, or other element whose role prohibits a name as its name. It now reads the empty name Playwright reads. The agent's observation still shows the title.
