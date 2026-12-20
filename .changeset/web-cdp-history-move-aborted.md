---
'@e2e-dev/web': patch
---

Fix `screen.back()` and `screen.forward()` in Chromium waiting out the whole timeout when the history entry now answers `204 No Content` or starts a download. They now fail at once with `ACTION_FAILED` (`net::ERR_ABORTED`) and the tab stays on its page.
