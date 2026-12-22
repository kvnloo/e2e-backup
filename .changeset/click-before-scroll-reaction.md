---
"@e2e-dev/web": patch
---

Fix `click()` and `tap()` on Chromium failing, or pressing another element, when the page hides or rewrites the target from the scroll that brought it into view, such as a "Load more" button an `IntersectionObserver` hides or a virtual list that reuses its rows. The press now lands before the page reacts to that scroll, as Playwright does.
