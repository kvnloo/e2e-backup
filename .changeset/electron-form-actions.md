---
'@e2e-dev/electron': patch
---

`fill`, `check`, `selectOption`, and `setInputFiles` reach more of a real app's forms: `fill` and `check` on the text of a label act on the control it names, `fill` works on an element inside a contenteditable, `check` reads a switch Chromium knows through `ElementInternals`, a role list, or an upper-case `aria-checked`, and `selectOption` looks for the option after the select takes focus, so a select that reorders its options on focus gets the one asked for. An element that a focus handler replaced is no longer edited after it left the page: the action fails with `ACTION_MAY_HAVE_COMMITTED`, since the focus reached the app. An in-memory file keeps the `mimeType` the test gave, and a directory or a path the file system cannot look up is refused as a file to upload.
