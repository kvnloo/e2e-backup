---
'@e2e-dev/web': patch
---

Fix `context.setCookies()` failing with `ENGINE_FAILURE` when the browser refuses a cookie, such as a `value` with a `;`. It now fails with `INVALID_ARGUMENT` and names the field when it can.
