---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` saving a wrong result over a cached step after its replay acted on another record. When the step names a number or an ID with digits, such as `Cancel order 41`, and a recorded check showed it, the new check for that element must show it too. Checks that drop it are rejected and the agent is told why. The stale recording is removed, so the step is recorded again on its next passing run.
