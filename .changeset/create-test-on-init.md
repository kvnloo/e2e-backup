---
"@e2e-dev/core": patch
"e2e": patch
---

Add `createTest(config)` to infer target, platform, and service fixture types directly from `e2e.config.ts`, and generate `tests/fixtures.ts` during `e2e init`.

- `createTest(config)` returns `e2e`'s `test` typed from the config's targets and services, chains `.extend(...)`, and throws `COLLECTION_ERROR` naming both files if a fixture created for one config is collected under a different `--config`.
- Fixed `ConfigBase` / `ConfigFixtures` in `@e2e-dev/core` so engines that narrow `context` (mobile and desktop) replace the base `context` type instead of keeping `context.create()` or exposing `context` in `beforeAll`.
- `e2e init` writes `e2e.config.ts` with `defineConfig`, scaffolds `tests/fixtures.ts`, and imports `test` from `./fixtures.js` and `expect` from `e2e` in example tests.
