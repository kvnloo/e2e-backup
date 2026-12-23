---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` on an element styled `-webkit-text-security` that also holds an open shadow root reading the real text. `<member-id style="-webkit-text-security: disc">AB123456</member-id>` now reads the masking dots, as `innerText` does.
