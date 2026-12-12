---
'@e2e-dev/mobile': patch
'@e2e-dev/limrun': patch
'@e2e-dev/browserstack': patch
'@e2e-dev/testmu': patch
'@e2e-dev/revyl': patch
'@e2e-dev/e2b': patch
---

Bump agent-device and the `@agent-device/*` provider plugins to 0.22.4. Each lease's agent-device daemon now starts and stops from the run's own process, without a helper process or the agent-device CLI.
