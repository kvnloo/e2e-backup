---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` on a Dutch `text-transform: capitalize` element that also holds an open shadow root reading only the `i` of an initial `ij` in upper case. `<h2 lang="nl">ijsselmeer</h2>` now reads `IJsselmeer`, as Chromium draws it.
