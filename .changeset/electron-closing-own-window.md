---
"@e2e-dev/electron": patch
---

Fix a locator's `check()`, `press()`, and `click({ modifiers })` failing with `ACTION_FAILED` when the action closes its own window.
