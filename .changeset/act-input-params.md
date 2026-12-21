---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` replay so a `unique()` value that matches a label or row ID cannot change the selected option or redirect a click.

Custom executors can use `actions.typeParam(target, path)` with a JSON Pointer from `step.inputParams`. The built-in agent uses `type_param`.

Re-record older `unique()` steps. Only simple forms replay. Fill each fresh value by reference and name the fixed options and final button in the instruction or plain params. Other `unique()` steps run live and fail under `--strict-cache` even after re-recording. See [fresh inputs](https://e2e.com/docs/reference/agent#unique).
