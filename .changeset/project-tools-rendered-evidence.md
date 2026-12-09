---
'e2e': patch
'@e2e-dev/core': patch
---

A tool from `createProjectTools` keeps what its `toModelOutput` renders as the step's evidence, so a custom executor that renders results with it never replays a value its model typed from one.
