---
'@e2e-dev/web': patch
---

Fix the `role=` selector in `screen.locator()` on Chromium missing an SVG element other than `<svg>` named by its child `<title>`. `screen.locator('role=button[name="Seat A1"]')` now finds `<g role="button"><title>Seat A1</title></g>`, as `getByRole()` and Playwright do.
