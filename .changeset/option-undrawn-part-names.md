---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix an option in a native `<select>` taking the alt text, `aria-label`, `title`, or SVG title of an icon inside it into its name, though the select does not draw the icon. `<option><img alt="Germany flag"> Deutsch</option>` is now named `Deutsch` by `getByRole()` and `toHaveAccessibleName()`, as in Playwright.
