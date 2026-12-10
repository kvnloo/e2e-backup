---
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
---

When a provider grants only some worker leases, `prepare()` waits up to 30 seconds to release them. A release failure or timeout appears in a notice and in the preparation error. Disposing a prepared run also stops waiting for a provider release when its cleanup signal aborts.
