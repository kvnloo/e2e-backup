---
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
---

When preparation fails after a provider grants worker leases, `prepare()` waits up to 30 seconds to release them. Mobile closes warmed sessions within the same deadline. A release failure or timeout appears in a notice and in the preparation error. Web includes failures from releases that finished before another release timed out. Disposing a prepared run also stops waiting for a provider release when its cleanup signal aborts.
