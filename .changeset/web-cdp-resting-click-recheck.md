---
'@e2e-dev/web': patch
---

Fix `click()`, `tap()`, `dblclick()`, and `secondaryTap()` on Chromium pressing another element when the pointer already rested on the point and the page moved a different element there after the actionability check, as a live list that re-sorts does. The element is now checked under the pointer right before the press, and the action locates it again when it moved.
