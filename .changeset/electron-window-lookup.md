---
'@e2e-dev/electron': patch
---

`electron.window({ url })` finds a window by its URL without reading the other windows' titles, and `electron.window({ title })` reads them in the order the windows first loaded a page, each within the lookup's time, so one busy window no longer holds up the match after it. A lookup that finds no window lists the open windows' titles or URLs. `electron.window()` refuses a matcher with no `title` or `url`, or one that is not a string or a RegExp, as `INVALID_ARGUMENT` (a RegExp from another realm is accepted), and every `electron` call reports a bad argument as the test's own mistake. `electron.evaluate()` refuses an argument JSON would change, such as `Infinity` or a function, instead of passing a different value to the main process.
