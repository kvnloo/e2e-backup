---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` on a block styled with a `::first-line` `text-transform` that also holds an open shadow root ignoring that transform. `<p>How to export data<sla-badge></sla-badge></p>` under `p::first-line { text-transform: uppercase }` now reads `HOW TO EXPORT DATA`, as `innerText` does.
