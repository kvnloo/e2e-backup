---
'@e2e-dev/web': patch
---

Fix `click()`, `dblclick()`, and `secondaryTap()` on Chromium around overlays that a hover handler mounts. A card whose `mouseenter` handler shows a "Quick view" overlay one task later no longer fails with `ACTION_FAILED`, and a tooltip that appears as the pointer arrives no longer takes the press silently. The target is now checked when the press reaches the page, and a press that would land on another element is held back and retried, as in Playwright.
