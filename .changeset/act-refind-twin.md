---
'@e2e-dev/core': patch
---

Fix `agent.act` acting on the next row's control of the same name, such as its Delete button, when an earlier action of the same model reply removed the target's row from a list. The model now gets `LOCATOR_NOT_FOUND` for that action and looks again.
