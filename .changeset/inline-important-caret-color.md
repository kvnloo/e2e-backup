---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix Chromium screenshots showing the text caret of a field whose inline style sets `caret-color` with `!important`. Screenshots now hide that caret too, as Playwright does, and the field's inline style is restored after the capture.
