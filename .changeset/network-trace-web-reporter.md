---
'@e2e-dev/web': patch
'@e2e-dev/html-reporter': patch
---

Add per-step network capture to `@e2e-dev/web` traces and a Network tab to `@e2e-dev/html-reporter`.

- With tracing on, `@e2e-dev/web` records `fetch`, `xhr`, `document`, `eventsource`, `ping`, and `beacon` requests with timing in every browser, plus bounded uncompressed 4xx/5xx response bodies. 2xx/3xx bodies are never captured.
- `@e2e-dev/html-reporter` shows network rows under each step and an attempt-level Network tab with resource type and error filters and search.

See [Debugging](https://e2e.com/docs/debugging) and [Security](https://e2e.com/docs/reference/security).
