---
'@e2e-dev/web': patch
---

Fix `locator.fill()` and `locator.clear()` on Chromium rejecting an input, textarea, or `contenteditable` element that the app moved into the page from a same-origin iframe with "Element is not an <input>, <textarea> or [contenteditable] element".
