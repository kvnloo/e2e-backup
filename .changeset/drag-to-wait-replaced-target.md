---
'@e2e-dev/web': patch
---

Fix `dragTo()` on Chromium failing with `ACTION_FAILED` when the app removes or hides the drop target after the source is pressed and renders it again a moment later. Like Playwright, it now waits for the target locator to match a shown element again until the action's timeout.
