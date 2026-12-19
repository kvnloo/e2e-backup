---
'@e2e-dev/web': patch
---

Fix `screen.back()` and `screen.forward()` on Chromium passing when another navigation or a later move replaced them, or when the page changed its fragment meanwhile. A replaced move now fails with `ACTION_FAILED`. A move to a page the back-forward cache restores, on a browser attached with `connect.cdpEndpoint`, no longer times out.

Also fix `screen.title()` on Chromium reading empty while a navigation commits or a dialog closes, and a reconnect with `connect.reconnectEndpoint` failing with a raw protocol error instead of `ENGINE_FAILURE` when the original tab closes during it.
