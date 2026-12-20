---
'@e2e-dev/web': patch
---

Fix `screen.locator(selector, { within })` on Chromium failing with `ENGINE_FAILURE` on a page with more than 50,000 matches even when `.first()`, `.last()`, `.nth()`, or `filter({ hasText })` picks one, when `within` is a `locator()` of selectors only. The position now applies in the page before the limit, as it does without `within`.
