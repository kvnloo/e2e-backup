---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix exact `getByLabel()` missing a field whose `<label>` is hidden, such as `<label for="code" hidden>Reference code</label>`. A hidden label still labels its field, as the substring and `RegExp` forms and Playwright's `getByLabel` already read it.
