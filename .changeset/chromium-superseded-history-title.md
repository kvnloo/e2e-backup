---
'@e2e-dev/web': patch
---

Fix `screen.back()` and `screen.forward()` on Chromium passing on another page when a different navigation replaced the move. They now fail with `ACTION_FAILED`.

Also fix `screen.title()` on Chromium returning an empty title while a dialog is open or a navigation has not committed; it now waits for the page within its timeout. Reconnecting with `connect.reconnectEndpoint` now fails with `ENGINE_FAILURE` when the original tab closes during the check, instead of a raw protocol error.
