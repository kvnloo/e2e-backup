---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `getByText()` with a regex on Chromium dropping an element when only a deeper descendant matches. `getByText(/^Error/)` now finds both `<div>Error: <span>failed with <code>Error 500</code></span></div>` and the `<code>`, as in Playwright, because only a match in a direct child or in the element's shadow root leaves the element out.
