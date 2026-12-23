---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `getByRole('cell', { name })` and `role=cell[name=...]` on Chromium leaving out the `summary` of a nested table without a `<caption>`. The nested table now adds its summary to the cell name, so a cell that holds `Summary <table summary="Sales by region">` is named "Summary Sales by region", as in Playwright.
