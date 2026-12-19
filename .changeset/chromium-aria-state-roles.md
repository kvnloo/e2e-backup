---
'@e2e-dev/web': patch
---

Fix `click()` and `fill()` on Chromium failing with `ACTION_FAILED` on a heading or text inside an `aria-disabled` container, or on a `contenteditable` with `aria-readonly` and no role, though `toBeEnabled()` and `toBeEditable()` pass on them. Actions now apply both attributes by role, as on WebKit and Firefox.
