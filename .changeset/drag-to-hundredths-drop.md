---
'@e2e-dev/web': patch
---

Fix `dragTo()` on Chromium dropping at the exact centre of a target with a fractional height, so a list that compares `pointerup` with the row's middle inserted after the row. Like Playwright, the drop point is now the centre rounded to hundredths of a pixel.
