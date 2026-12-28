---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.assert`, `agent.waitFor`, and `agent.extract` dropping billed tokens, cost, and `provider` token accounting when a model answer is rejected before a repair round or fails with `MODEL_OUTPUT_INVALID`.
