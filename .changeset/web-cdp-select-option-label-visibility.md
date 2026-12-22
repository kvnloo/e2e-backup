---
'@e2e-dev/web': patch
---

Fix `locator.selectOption()` on Chromium checking visibility on the `<select>` a matched `<label>` names instead of on the label itself. A visible label of a hidden native `<select>` now selects the option, and a hidden label of a visible `<select>` waits, as in Playwright.
