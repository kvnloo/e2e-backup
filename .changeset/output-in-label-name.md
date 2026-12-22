---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix an `<output>` inside a control's `<label>` becoming part of the control's accessible name. In `<label>Budget <input type="range"> <output>100</output></label>`, `getByRole('slider', { name: 'Budget' })` now finds the slider and `toHaveAccessibleName('Budget')` passes, as in Playwright.
