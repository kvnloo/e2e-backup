---
'@e2e-dev/electron': patch
---

`fill`, `check`, `selectOption`, and `setInputFiles` reach more of a real app's forms: `fill` and `check` on the text of a label act on the control it names, `fill` works on an element inside a contenteditable, `check` reads a switch Chromium knows through `ElementInternals`, a role list, or an upper-case `aria-checked`, and `selectOption` waits for the option a select adds when it takes focus. An element that a focus handler replaced is located again rather than edited. An in-memory file keeps the `mimeType` the test gave, and a directory is refused as a file to upload.
