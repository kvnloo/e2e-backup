---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `textContent()`, `toHaveText`, and `toContainText` ignoring CSS `text-transform` on SVG `<text>` when the element read also holds an open shadow root, so a chart label styled `uppercase` reads `MON`, as it is drawn, instead of `Mon`.
