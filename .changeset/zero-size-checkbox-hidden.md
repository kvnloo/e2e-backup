---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `isVisible()`, `toBeVisible()`, and `{ visible: true }` reading a checkbox or radio with no size as visible when a visible label wraps it (as in Element Plus). It now reads hidden, as Playwright reads it. `getByRole()` still finds it, `check()` still clicks it through its label, and the agent still sees it.
