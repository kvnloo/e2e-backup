---
'@e2e-dev/web': patch
---

Fix `fill()` on Chromium refusing a date, time, color, or range input whose own focus handler opens a modal dialog or makes the field read-only, disabled, or hidden. The value is now set and `input` and `change` fire, as in Playwright.
