---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` replay so a `unique()` value that matches a label or row ID cannot change the selected option or redirect a click.

Re-record older `unique()` steps before using `--strict-cache`. See [fresh inputs](https://e2e.com/docs/reference/agent#unique).
