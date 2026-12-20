---
'@e2e-dev/desktop': patch
---

Fix `context.screens()` and `observe()` listing attached modal sheets and inlined dialogs already present in their parent window's accessibility tree as separate screens.
