---
'@e2e-dev/web': patch
---

Fix `locator.fill()` and `locator.clear()` on Chromium refusing a `contenteditable` element with `aria-readonly="true"` and no ARIA role that takes it. They now read `aria-readonly` as `toBeEditable()` does, only on roles such as `textbox` that support it.
