---
"@e2e-dev/web": patch
---

Fix `screen.evaluate()` reading each property of its argument twice, so a getter ran twice and the page received a different value than the one checked.
