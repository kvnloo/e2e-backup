---
'@e2e-dev/web': patch
---

Fix `selectOption()` on Chromium scrolling a scrolled `<select multiple>` list to the new option, which changed what `toBeInViewport()` saw for the other options. The list now keeps its scroll position, as in Playwright.
