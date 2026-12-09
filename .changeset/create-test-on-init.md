---
"@e2e-dev/core": patch
"e2e": patch
---

Add `createTest(config)` to infer target, platform, and service fixture types directly from `e2e.config.ts`, and generate `tests/e2e.ts` during `e2e init`.

- `createTest(config)` returns a `test` API typed from the config's targets and services, chains `.extend(...)`, and throws `COLLECTION_ERROR` if a fixture created for one config file is collected under a different `--config` file.
- Fixed `ConfigBase` / `ConfigFixtures` in `@e2e-dev/core` so engines that narrow `context` (mobile and desktop) replace the base `context` type instead of keeping `context.create()` or exposing `context` in `beforeAll`.
- `e2e init` writes `e2e.config.ts` with `defineConfig`, scaffolds `tests/e2e.ts`, and imports `test` from `./e2e.js` and `expect` from `e2e` in example tests.
