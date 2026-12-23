---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `getByRole()` and `toHaveAccessibleName()` naming a control from a whole `<figure>` inside its `<label>` or `aria-labelledby` target, such as an image choice card ("Visa logo Visa card"). The figure now gives only its `<figcaption>` ("Visa card"), as in Playwright.
