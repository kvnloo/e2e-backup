---
'@e2e-dev/web': patch
---

Fix `dragTo()` on Chromium failing with `ACTION_FAILED` when pressing the source uncovers, enables, or stops the drop target, or when scrolling to the target before the press closes the source. Like Playwright, it now presses the source first and then waits for the target. A drag whose target stays covered still releases the source without a click.
