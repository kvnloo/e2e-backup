---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix exact `getByLabel()` missing a field whose label marks a word break with a zero-width space or a soft hyphen (`&shy;`). `getByLabel('Coworker')` now matches `<label>Co&shy;worker</label>`, as the substring form already did.
