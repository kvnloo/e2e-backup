---
"@e2e-dev/web": patch
---

Fix Chromium console entries in `app.logs` and `screen.logs` dropping the holes of a sparse array, so `console.log([1, , 3])` was recorded as `[1, 3]`. Holes now print as `empty` or `empty x N`, as in `[1, empty, 3]`.
