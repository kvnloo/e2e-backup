---
'@e2e-dev/web': patch
---

Fix `screen.evaluate()` copying an object its result reaches more than once, so `s.selected === s.items[0]` was `false` and a store whose snapshots share data could take seconds to return or time out. The result now has one object for each object the page returned, as in Playwright.
