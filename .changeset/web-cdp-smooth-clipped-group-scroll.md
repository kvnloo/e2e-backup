---
'@e2e-dev/web': patch
---

Fix `click()` and `hover()` on Chromium scrolling the page on a smooth-scrolling page when the element is hidden inside a scrollable list and sits in an `overflow: hidden` group, such as a grouped dropdown menu. They now scroll only the list when that shows the element, as Playwright does, so a menu that closes on page scroll stays open.
