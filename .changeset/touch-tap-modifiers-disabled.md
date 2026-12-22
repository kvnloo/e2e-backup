---
"@e2e-dev/web": patch
---

Fix `tap({ modifiers })` with `web({ touchscreen: true })` on Chromium tapping a disabled element that the page enables while a modifier key is held. The tap now fails on the disabled element like `click({ modifiers })`.
