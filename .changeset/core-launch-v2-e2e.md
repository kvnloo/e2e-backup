---
'e2e': minor
---

**Breaking:** `context.create({ name })` refuses `context-<n>`: a context a `launch()` context's `create()` opens unnamed inside a test is reported under that name. A context also gets `[Symbol.asyncDispose]()`, so `await using guest = await context.create({ name: 'guest' })` closes it at the end of the block; on the test's own context it does nothing.

`agent.act(instruction, { cacheKey })` fails with `INVALID_ARGUMENT` in a test: a test's recordings are keyed by the test already.
