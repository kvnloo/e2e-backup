---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Every target needs an engine and gets its platform from that engine. A target without `engine` or with a `platform` key fails with `INVALID_CONFIG`. Move the label to the engine, or drop it if the engine already declares it. An API-only project now runs its tests on a target with a `defineEngine({ name, version, spiVersion: 1, platform: 'api' })` stub that drives nothing, as [API testing](https://e2e.com/docs/api-testing#without-a-browser) shows. `Engine.platform` and `EngineManifest.platform` are required. `EngineHandle.platform` stays optional in the type so a handle typed by an older installed copy of `@e2e-dev/core` still type-checks. At run time, a target rejects a handle with no platform. If an engine omits `platform`, `defineEngine()` and `connectEngine()` reject it with `INVALID_CONFIG` and name the engine. `serveEngine()` also refuses to serve it. `engine-manifest-v1.schema.json` lists `platform` in `required`. `e2e doctor --json` always names each target's engine, and `doctor-v1.schema.json` requires `engine` on each target. `e2e init` no longer offers `--engine none`.
