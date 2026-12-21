---
"@e2e-dev/web": patch
---

Fix `screen.evaluate()` to throw `INVALID_ARGUMENT` when a result inherits from
a custom prototype rooted at `null`, including instances of classes that extend
`null`, instead of silently dropping inherited fields.
