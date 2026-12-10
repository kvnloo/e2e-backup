---
'@e2e-dev/bidi': patch
---

Report `app.logs`, `app.errors`, `screen.logs`, and `screen.errors` on a `bidi()` target: each console call with its level and where it was made, and each uncaught error or unhandled rejection with its `name`, `message`, and `stack`, from the tab, or a frame of the tab, that logged it.
