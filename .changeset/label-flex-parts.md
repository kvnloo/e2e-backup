---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix exact `getByLabel()` missing a field whose `<label>` splits one word across flex or grid items, such as `<span>계정</span><span>번호</span>`. The label now also matches as the joined word, as Playwright's `getByLabel` reads it.
