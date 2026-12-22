---
'@e2e-dev/web': patch
---

Fix `click()` and `check()` on Chromium pressing a link inside an inline element, such as a consent `<label>` that starts with its checkbox and ends with a Terms link. They now press the first piece of the element's content that is in the viewport, here the checkbox, as Playwright does.
