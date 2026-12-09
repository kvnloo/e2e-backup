---
"e2e": patch
---

Add `createTest(config)` to infer target, platform, and service fixture types directly from `e2e.config.ts`, and generate `fixtures/test.ts` during `e2e init`.

- `createTest(config)` returns the same runtime `test` as `e2e`, typed from the config's targets and services, and chains custom fixtures via `.extend(...)`.
- `e2e init` writes `e2e.config.ts` with `defineConfig`, scaffolds `fixtures/test.ts` (warning and overwriting an existing regular `fixtures/test.ts` when creating a new config), and imports `test` from `../fixtures/test.js` and `expect` from `e2e` in example tests.
- `e2e run --watch` watches `fixtures/` recursively when present.
