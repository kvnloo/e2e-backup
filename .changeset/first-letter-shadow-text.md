---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` on a block styled with a `::first-letter` `text-transform` that also holds an open shadow root ignoring that transform. `<p>paid<status-mark></status-mark></p>` under `p::first-letter { text-transform: uppercase }` now reads `Paid`, as `innerText` does.
