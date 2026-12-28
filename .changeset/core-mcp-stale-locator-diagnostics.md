---
'@e2e-dev/core': patch
'e2e': patch
---

Run `e2e mcp` test-line locator probes without retrying stale reads when the current observation is truncated so actions return immediately while still emitting test lines on truncated observations.
