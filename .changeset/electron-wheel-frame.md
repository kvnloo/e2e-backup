---
'@e2e-dev/electron': patch
---

`electron.mouse.wheel()` now waits for the window's next frame, so the page has received the wheel event when the call resolves. Before, on Linux, a window created with `show: false` that had just repainted, for example after a key edit, could get the event up to a second after the call resolved. A check that ran right after the call did not see the scroll.
