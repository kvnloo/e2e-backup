---
'@e2e-dev/core': patch
'e2e': patch
---

`secrets.get(name)` now always returns a pure opaque `Secret` reference without consulting any active runner secret registry, so re-evaluating `e2e.config.ts` during test collection (such as a runtime `import config from '../e2e.config.js'` from `fixtures/test.ts`, including under `--config <other>`) no longer crashes with `SECRET_UNAVAILABLE`. Secret existence and namespace separation (`config.secrets` vs. `credentials.user(name).password`) are enforced at the point of use (config load for `app.basicAuth`, `locator.fill`, and `agent.act` / `agent.assert` / `agent.waitFor` params), and coercing a `secrets.get()` handle to a string or JSON now consistently throws `INVALID_CONFIG` everywhere.
